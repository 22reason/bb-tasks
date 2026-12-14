// What Main and the orchestrators get at session start. No agent tools: they use OB's MCP
// server and `vb` directly. The plugin hands them three things, and only while the agents
// switch is on:
//
//   1. Env, to Main's thread and each registered orchestrator's thread only
//      (bb.providers.experimental_contributeEnv("claude-code")): BOARD_URL (vb), BOARD_MCP_URL
//      (the user-scope `board` MCP entry), BOARD_TOKEN (the role's token from the plugin's
//      secret settings), BOARD_PROFILE (Main: "main"; an orchestrator: its project's slug).
//      Read when the provider process starts, so a change needs that thread restarted.
//   2. Instructions (bb.agents.configure, under 32,768 characters): the role and profile, the
//      channels, the exact MCP calls and vb commands, the inbox rules in words, the standing
//      orders verbatim, and for Main the registry as data.
//   3. The bb-board skill.
//
// Workers and their children get no OB access. The only instruction they get is where to
// report, read from bb's thread data (the parent), never from titles:
//   - a task's worker or owner, or a child of one or of an orchestrator, reports to its parent
//     when it has one, and only to it. Main's other children and forks get nothing;
//   - a task's owner thread (label thread.<id>=owner) with no parent reports to the task's
//     orchestrator (Main when the project has none);
//   - anything else gets nothing.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Config, Project, ThreadId } from "../shared/model";
import type { Projection } from "./board/projection";
import { LABEL } from "./board/vocab";

export const SKILL = "bb-board";
export const INSTRUCTIONS_CAP = 32_768;

export type Role = { is: "main" } | { is: "orchestrator"; project: Project } | { is: "none" };

/** Main and the orchestrators: the threads that get OB access. */
export function roleOf(p: Projection, thread: ThreadId | null): Role {
	if (!thread) return { is: "none" };
	if (p.configView().main === thread) return { is: "main" };
	const project = p.projects().find((x) => x.orchestrator === thread);
	return project ? { is: "orchestrator", project } : { is: "none" };
}

export type Report = { to: "parent"; thread: ThreadId } | { to: "orchestrator"; thread: ThreadId; task: string } | null;

export type ThreadRef = { id: ThreadId; parentThreadId: ThreadId | null; sourceThreadId?: ThreadId | null };

/**
 * Where a thread outside Main and the orchestrators reports. Only threads in bb Tasks' task work
 * get a rule: a task's worker or owner, or the child of one or of an orchestrator (which spawns
 * workers). Main's children aren't task work: Main routes work to orchestrators. A fork
 * (sourceThreadId set) is a side chat, the user's own.
 */
export function reportOf(p: Projection, thread: ThreadRef): Report {
	if (thread.sourceThreadId) return null;
	const role = p.roleOf(thread.id);
	if (role === "main" || role === "orchestrator" || role === "summarizer") return null;
	const parent = thread.parentThreadId;
	const parentRole = parent ? p.roleOf(parent) : null;
	const inWork =
		role === "worker" ||
		role === "owner" ||
		parentRole === "worker" ||
		parentRole === "owner" ||
		parentRole === "orchestrator";
	if (!inWork) return null;
	if (parent) return { to: "parent", thread: parent };
	if (role !== "owner") return null;
	for (const id of p.byThread.get(thread.id) ?? []) {
		const root = p.roots.get(id);
		if (!root || root.labels[LABEL.link(thread.id)] !== "owner" || !p.isWorkTask(id)) continue;
		const route = p.routeOf(id);
		if (route.thread && route.thread !== thread.id)
			return { to: "orchestrator", thread: route.thread, task: p.keyOf(root) };
	}
	return null;
}

export function reportInstructions(r: Exclude<Report, null>): string {
	return r.to === "parent"
		? `Report to the thread that started you, and only to it. When your work is done, or you are blocked and need a decision, send one report to your parent thread with bb thread tell ${JSON.stringify(r.thread)} --message-file -. Give the outcome, file or PR links, and any decision needed in at most 10 lines. Put details in a file. Send no progress updates. Do not contact the user or any other thread.`
		: `You own task ${r.task}. When it is done, or you are blocked and need a decision, send one report to its orchestrator with bb thread tell ${JSON.stringify(r.thread)} --message-file -. Give the outcome, file or PR links, and any decision needed in at most 10 lines. Put details in a file. Send no progress updates.`;
}

export type AgentEnv = { url: string; mcpUrl: string; mainToken: string | null; orchToken: string | null };

export function envFor(role: Role, env: AgentEnv): { name: string; value: string; reason: string }[] {
	const token = role.is === "main" ? env.mainToken : role.is === "orchestrator" ? env.orchToken : null;
	if (!token) return [];
	const profile = role.is === "main" ? "main" : role.is === "orchestrator" ? role.project.slug : "";
	const reason =
		role.is === "main"
			? "bb Tasks: Main reads and writes the bb board"
			: `bb Tasks: the ${profile} orchestrator writes the bb board`;
	return [
		{ name: "BOARD_URL", value: env.url, reason },
		{ name: "BOARD_MCP_URL", value: env.mcpUrl, reason },
		{ name: "BOARD_TOKEN", value: token, reason },
		{ name: "BOARD_PROFILE", value: profile, reason },
	];
}

const RULES = [
	"The inbox rules (OB enforces them and answers a bad item with invalid_block or rule_failed, the field and how to fix it):",
	"- Plain English. The title (ask) is one line under 120 characters. The body (why) is at most 4 short sentences and 480 characters, and gives the whole context.",
	"- Ids, jargon, commands and the long version go in the details: Markdown after the block.",
	"- action, approval, secret and review items need steps the user can follow without opening anything else. Each step says what to do (do), where exactly (where: a URL, an absolute path, or App > Screen), the exact values or the command, and how to check it worked (check). At least one step carries a value, a command, a URL or a path.",
	"- Never write 'see the details', 'in the report', 'as discussed', TBD, TODO, <placeholders>, 'somewhere' or '...'.",
	"- Agents never run the user's steps for them. The button reads Done, so a command the user must run is an instruction to them. Set needsOutput when you need the output back: Done, Looks good and Approve stay locked until the user pastes it. Set agentCanRun only when an agent could do the steps safely.",
	"- Steps and needsOutput go inside the bb.ask@1 block in text; create_task has no steps argument. vb can't create a held task: from the shell, run the skill's file-item.mjs.",
	"- review, approval and action items, decision and question items about a file or page, review holds and done outcomes that produce something to check carry their materials, since the user often reads on a phone where a bare path is dead text: an evidence entry with an absolute path or an https url, a host label naming the machine that holds the file (main, laptop, desktop), and the file attached to OB with vb reply <id> \"<what it is>\" --attach <file> unless it is secret. Never point at credentials (.env, keys, .ssh, token files). The bb-board skill has the details.",
	"- Never ask for secret values in chat. File a secret item whose names are env var names (RECEIPTS_TOKEN), with the thread that needs them and its env file (relative to that thread's workspace, default .env). The user fills them in the Inbox and bb Tasks writes the file. It never replaces a line the file has unless the item carries the label secret.overwrite=yes; set that only to rotate a value. If the user picks bb's form instead, run the one line bb Tasks sends, in the background: the form closes when the command dies, and the line's end tells bb Tasks whether bb wrote the file.",
].join("\n");

const ITEM_EXAMPLE = (slug: string, task: string) =>
	`create_task {"channel":"inbox/${slug}","id":"<a short id you choose>","hold":{"kind":"decision","reason":"Where should receipt photos live?"},"labels":{"task":"${task}","source":"<the bb thread that raised it>"},"text":"\`\`\`json#bb.ask@1\\n{\\"kind\\":\\"decision\\",\\"ask\\":\\"Where should receipt photos live?\\",\\"why\\":\\"The receipt view stores a photo per receipt. Phone storage is free but photos vanish with the app.\\",\\"options\\":[{\\"label\\":\\"Keep photos on the phone\\"},{\\"label\\":\\"Upload photos to R2\\"}],\\"pick\\":0}\\n\`\`\`\\nDetails: the worker's notes are in /abs/path/notes.md."}`;

const CLOSE =
	'Act on [bb-tasks] messages. After acting on an answer, close the item: claim_task {"id":"<item>"}, then complete_task {"id":"<item>","epoch":<epoch>,"token":"<token>","result":"<one line>"}. To ask the user more, block_task {"id":"<item>","kind":"decision","reason":"..."} again. On a dismissal, re-plan the task that needed the item (set_task_needs without it, or a new item). On a cancellation, stop the task\'s workers.';

const ACCESS =
	"Use the `board` MCP server, or `vb` in the shell (npx -y -p @vercel/board@0.53.0 vb). BOARD_URL, BOARD_TOKEN and BOARD_PROFILE are set in your environment; never print BOARD_TOKEN.";

function standingOrders(config: Config): string {
	return config.orders
		? `The user's standing orders follow verbatim.\n<user-standing-orders>\n${config.orders.text}\n</user-standing-orders>`
		: "";
}

export function reportBack(orchestrator: ThreadId): string {
	return `When the whole task is done, or you are blocked and need a decision, send one report to the thread that started you with bb thread tell ${JSON.stringify(orchestrator)} --message-file -. Give the outcome, file or PR links, and any decision needed in at most 10 lines. Put details in a file. Send no progress updates. Do not contact the user directly. Threads you start report to you, not to this thread: give them this contract with your own thread id.`;
}

export function mainInstructions(config: Config, projects: Project[]): string {
	const registry = projects.map((p) => ({
		name: p.name,
		projectId: p.projectId,
		slug: p.slug,
		prefix: p.prefix,
		orchestrator: p.orchestrator,
		registryId: p.registryId,
	}));
	return cap(
		[
			`You are Main for bb Tasks. Tasks, the user's Inbox, the orchestrator registry and the standing orders live on open-board (OB), board "bb". ${ACCESS} You write as bb-main+main. The ${SKILL} skill has every convention with examples.`,
			"Channels: tasks/<slug> holds each project's work tasks, inbox/<slug> the items waiting on the user, inbox/main your own items that belong to no project, bb/projects the registry (one root per bb project), bb/orders the standing orders (each reply a full version), bb/config Main and the models (only the user writes it).",
			"Route the user's work to its project's orchestrator with bb thread tell. Orchestrators file tasks and spawn workers. Keep exactly one orchestrator per project. When you file a project's task yourself, send its key and id with the work: the orchestrator works on that task and files no other. Look a key up before filing (list_tasks with label board.number=N in tasks/<slug>) and never file a second task for it.",
			'Register an orchestrator with set_labels on the project\'s registry root: set_labels {"id":"<registryId>","set":{"orch":"thr_x"},"if":{"orch":null}}. To replace one, put the current thread in "if" instead of null. A new orchestrator gets OB access from its next session: spawn it with a short first prompt, register it, then send it work.',
			`File what needs the user as an item: a task created held in inbox/<slug> (inbox/main when it belongs to no project) whose text is a bb.ask@1 block, then Markdown details. Example: ${ITEM_EXAMPLE("main", "<work task id, if any>")}`,
			RULES,
			'When a task waits on an item, add it to the task\'s needs: set_task_needs {"id":"<task>","needs":["<its current needs>","<item>"]}. OB shows the task waiting and readies it when the item completes.',
			CLOSE,
			'When the user changes the standing orders, post the whole new text as a reply in bb/orders with after set to the newest version: reply {"re":"<orders root>","text":"<full text>","after":"<newest reply id>"}. You can\'t change bb/config: only the user assigns Main and models, in Setup.',
			standingOrders(config),
			`Projects, as data: ${JSON.stringify(registry)}`,
		],
		`Projects, as data: ${JSON.stringify(registry.map((p) => ({ slug: p.slug, prefix: p.prefix, orchestrator: p.orchestrator, registryId: p.registryId })))}`,
	);
}

export function orchestratorInstructions(project: Project, config: Config, self: ThreadId): string {
	const s = project.slug;
	return cap([
		`You are the orchestrator for project ${JSON.stringify(project.name)} in bb Tasks. Its tasks live on open-board (OB), board "bb", in tasks/${s}; items for the user go in inbox/${s}. ${ACCESS} You write as bb-orch+${s}. You own what you create there; a replacement orchestrator for this project inherits it. The ${SKILL} skill has every convention with examples.`,
		`Work that names a key with your prefix (${project.prefix}-N) already has its task, even when Main filed it: look it up with list_tasks {"channel":"tasks/${s}","state":"all","label":["board.number=N"]} and use that task. Never file a second task for it. A key with another prefix is another project's task: don't look its number up in tasks/${s}, ask Main. If the task is failed, reopen it; if it is completed or canceled, tell Main and wait. Run a task Main filed like your own: link, reply, set its needs, hold, claim, finish or cancel it yourself.`,
		`File work with no key before it starts: create_task {"channel":"tasks/${s}","id":"<a short id you choose>","text":"<title>\\n\\n<plain description of done>"}. The answer carries the label board.number N; the task's key is ${project.prefix}-N. Spawn workers as your children (bb thread spawn --parent-self) with --title "${project.prefix}-N: <title>", link each one with set_labels {"id":"<task>","set":{"thread.<worker thread id>":"worker"}}, and put this contract in every worker prompt: ${reportBack(self)}`,
		'Record progress as replies in the task\'s thread, labeled with the outcome and the thread: reply {"re":"<task>","text":"Opened PR #42 with the receipt view","labels":{"outcome":"pr","thread":"<worker thread id>"}}. Outcomes: plan, start, research, build, pr, merge, deploy, ask, find, msg, answer, fail, done. Put the PR URL in pr, the merge SHA in merge and the production state in deploy. Say what was achieved, never which tools ran.',
		'When the user should look at a result, hold the task: block_task {"id":"<task>","kind":"review","reason":"<what to look at, one line>"}. It shows in the Inbox. When the task is done: claim_task, then complete_task with a one-line result. When it can\'t be done: claim_task, then fail_task with the reason.',
		`File every decision, blocker, approval or credential the user must handle as an item: a task created held in inbox/${s} whose text is a bb.ask@1 block, then Markdown details. Offer options and your pick where you can. Example: ${ITEM_EXAMPLE(s, "<work task id>")}`,
		`Then add the item to the task's needs: set_task_needs {"id":"<task>","needs":["<its current needs>","<item>"]}. OB shows the task waiting on the user and readies it when the item completes.`,
		RULES,
		CLOSE,
		standingOrders(config),
	]);
}

/** Joins the parts; past the cap, the last part is swapped for `tail` (Main's registry, shortened), then cut. */
function cap(parts: string[], tail?: string): string {
	let text = parts.filter(Boolean).join("\n\n");
	if (text.length > INSTRUCTIONS_CAP && tail) text = [...parts.slice(0, -1), tail].filter(Boolean).join("\n\n");
	return text.length > INSTRUCTIONS_CAP ? `${text.slice(0, INSTRUCTIONS_CAP - 1)}…` : text;
}

export type AgentsDeps = {
	projection: () => Projection | null;
	enabled: () => boolean;
	env: () => AgentEnv | null;
};

export type AgentConfig = { tools: []; skills: string[]; instructions?: string };

/** What bb.agents.configure answers for a thread. Pure over the projection. */
export function agentConfig(p: Projection | null, enabled: boolean, thread: ThreadRef): AgentConfig {
	if (!p || !enabled) return { tools: [], skills: [] };
	const role = roleOf(p, thread.id);
	const config = p.configView();
	if (role.is === "main") return { tools: [], skills: [SKILL], instructions: mainInstructions(config, p.projects()) };
	if (role.is === "orchestrator")
		return { tools: [], skills: [SKILL], instructions: orchestratorInstructions(role.project, config, thread.id) };
	const report = reportOf(p, thread);
	return report ? { tools: [], skills: [], instructions: reportInstructions(report) } : { tools: [], skills: [] };
}

export function registerAgents(bb: BbPluginApi, deps: AgentsDeps): void {
	bb.agents.configure((ctx) =>
		agentConfig(deps.projection(), deps.enabled(), {
			id: ctx.thread.id,
			parentThreadId: ctx.thread.parentThreadId ?? null,
			sourceThreadId: ctx.thread.sourceThreadId ?? null,
		}),
	);
	bb.providers.experimental_contributeEnv("claude-code", (ctx) => {
		const p = deps.projection();
		const env = deps.env();
		if (!p || !env || !deps.enabled()) return [];
		return envFor(roleOf(p, ctx.threadId), env);
	});
}
