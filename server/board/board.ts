// Board: the plugin's one door to open-board. A projection loaded from a snapshot (paged
// GET /tasks and GET /threads) and kept live from GET /events over SSE; every read the UI
// and the notifier make is answered from memory. Writes are named by intent. The module
// hides tokens, profiles, idempotency ids and the two-write sequences (reply, then the state
// change). The user's actions are written with the user's token, the plugin's own writes
// with the bot token under a profile.

import { createHash } from "node:crypto";
import type {
	AnswerAction,
	BoardChannel,
	BoardRow,
	Config,
	InboxEntry,
	Item,
	Live,
	Material,
	ModelChoice,
	Project,
	Reaction,
	TaskDetail,
	TaskSummary,
	ThreadId,
	TimelineEntry,
} from "../../shared/model";
import { type Follow, type Identity, isObError, ObClient, UI_LIMITS } from "./client";
import { emojiOf } from "./emoji";
import { type MachineInfo, NO_MACHINES, offeredAttachment } from "./materials";
import { type Change, Projection, type ThreadInfo } from "./projection";
import {
	actorOf,
	type AnswerBlock,
	type AskInput,
	at,
	bbOriginLabels,
	CHANNEL,
	createdAtOf,
	DEFAULT_PRINCIPALS,
	decodeAnswer,
	decodeAnswerBlock,
	decodeDelivery,
	decodeTaskText,
	deliveryLabels,
	encodeAnswerText,
	encodeAskText,
	encodeModel,
	encodeSnooze,
	fencedSchemas,
	HIDDEN_LABEL,
	ID,
	isInboxChannel,
	isTaskChannel,
	itemLabels,
	LABEL,
	oneLine,
	type Principals,
	PROFILE,
	projectLabels,
	prose,
	SCHEMA,
	slugFor,
	type WireEvent,
	type WireMessage,
} from "./vocab";
import type { BbOrigin, DeliveryStatus, ItemKind } from "../../shared/model";
import { takesOutput } from "../../shared/model";
import { QUEUE_OUTCOME, taskHistory } from "../../shared/queue";

export type Tokens = { user: string; bot: string; main?: string | null; orch?: string | null };
export type Watcher = "inbox" | "work";
/** What a user reply asks of OB state. */
export type Intent = { to: "unblock" } | { to: "cancel"; reason: string } | { to: "none" };

export class UserError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UserError";
	}
}

const PALETTE = [
	"#2563eb",
	"#16a34a",
	"#d97706",
	"#dc2626",
	"#7c3aed",
	"#0891b2",
	"#db2777",
	"#65a30d",
	"#ea580c",
	"#4f46e5",
];

/** "Harbor API" -> "HA"; "lumen" -> "LUM". Uppercase letters and digits, starts with a letter. */
export function defaultPrefix(name: string, taken: Set<string>): string {
	const words = name
		.replace(/[^A-Za-z0-9 ]/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	let base = (words.length > 1 ? words.map((w) => w[0]).join("") : (words[0] ?? "P").slice(0, 3)).toUpperCase();
	if (!/^[A-Z]/.test(base)) base = `P${base}`;
	base = base.slice(0, 6);
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) if (!taken.has(`${base}${n}`)) return `${base}${n}`;
}

const WORDS: Record<AnswerAction, string> = {
	pick: "",
	text: "",
	approve: "Approved.",
	deny: "Denied.",
	done: "Done.",
	looks_good: "Looks good.",
	retry: "Retry.",
	agent: "Ask an agent to do it.",
	secret_added: "Added in bb secrets.",
	dismiss: "Dismissed.",
	cancel: "Cancelled.",
};

/** The user's words never carry a bb.answer block: only the plugin appends one, after its checks. */
function refuseAnswerBlock(text: string): void {
	if (fencedSchemas(text).includes(SCHEMA.answer))
		throw new UserError("Your words can't carry a bb.answer block: bb Tasks adds the one for your button.");
}

/** What an answer's words carry past the button's own words: the pasted output, if any. */
export function outputOf(words: string, action: AnswerAction): string {
	const w = words.trim();
	const lead = WORDS[action];
	return (lead && w.startsWith(lead) ? w.slice(lead.length) : w).trim();
}

export type AnswerRequest = {
	id: string;
	action: Exclude<AnswerAction, "dismiss" | "cancel">;
	option?: number;
	text?: string;
	clientId: string;
};

/** Work-task threads kept for their materials, newest used last. */
const MAX_TASK_THREADS = 100;

export class Board {
	readonly p: Projection;
	private follow: Follow | null = null;
	private listeners = new Set<(c: Change & { live: Live }) => void>();
	private state: Live = "catching_up";
	private user: Identity;
	/** The UI's calls: retried for seconds, so an RPC answers before bb gives up on it. */
	readonly ui: ObClient;
	private openedAt = 0;
	private retryingSince: number | null = null;
	private resnapshot: ReturnType<typeof setInterval> | null = null;
	/**
	 * Work-task threads read for their materials, by the projection's revision of the thread: a
	 * held card or an attachment request reads OB again only after the thread changed.
	 */
	private taskThreads = new Map<
		string,
		{ rev: string; thread: Promise<{ message: WireMessage; replies: WireMessage[] }> }
	>();

	private constructor(
		readonly client: ObClient,
		readonly tokens: Tokens,
		readonly principals: Principals,
		threads: ThreadInfo,
		userName: string,
		private readonly log: (message: string) => void,
		readonly now: () => number,
	) {
		this.p = new Projection(principals, threads, userName);
		this.user = { token: tokens.user };
		this.ui = client.scoped(UI_LIMITS);
	}

	/** Who each token is, from GET /me. Tokens not given read as the defaults. */
	static async principals(client: ObClient, tokens: Tokens): Promise<{ principals: Principals; userName: string }> {
		const me = async (token: string | null | undefined, fallback: string) =>
			token ? (await client.me({ token })).principal : fallback;
		const [user, bot, main, orch] = await Promise.all([
			client.me({ token: tokens.user }),
			me(tokens.bot, DEFAULT_PRINCIPALS.bb),
			me(tokens.main, DEFAULT_PRINCIPALS.main),
			me(tokens.orch, DEFAULT_PRINCIPALS.orch),
		]);
		return { principals: { user: user.principal, bb: bot, main, orch }, userName: user.name || user.handle };
	}

	/** Load the snapshot, then follow the feed. Resolves once reads are answerable. */
	static async open(deps: {
		client: ObClient;
		tokens: Tokens;
		threads: ThreadInfo;
		machines?: MachineInfo;
		log?: (message: string) => void;
		now?: () => number;
		live?: boolean;
	}): Promise<Board> {
		const { principals, userName } = await Board.principals(deps.client, deps.tokens);
		const board = new Board(
			deps.client,
			deps.tokens,
			principals,
			deps.threads,
			userName,
			deps.log ?? (() => {}),
			deps.now ?? Date.now,
		);
		board.p.machines = deps.machines ?? NO_MACHINES;
		const cursor = await board.snapshot();
		if (deps.live !== false) board.startFeed(cursor);
		return board;
	}

	/** The head first, so nothing written while the snapshot loads is lost: the feed replays it. */
	async snapshot(): Promise<string> {
		const bot = this.bot(PROFILE.bb);
		const head = await this.client.head(bot);
		const [tasks, items, projects, config, orders] = await Promise.all([
			this.client.allTasks(bot, CHANNEL.tasksTree),
			this.client.allTasks(bot, CHANNEL.inboxTree),
			this.client.allThreads(bot, CHANNEL.projects),
			this.client.allThreads(bot, CHANNEL.config),
			this.client.allThreads(bot, CHANNEL.orders),
		]);
		for (const s of [...projects, ...config, ...orders, ...tasks, ...items]) {
			this.p.apply(s.message);
			if (s.last) this.p.apply(s.last);
		}
		// Items need their replies (the answer and its receipt); one fetch per item thread with more than one.
		const more = items.filter((s) => s.replies > 1).map((s) => s.message.id);
		await pool(more, 8, async (id) => {
			const t = await this.client.allReplies(bot, id);
			for (const r of t.replies) this.p.apply(r);
		});
		this.openedAt = this.now();
		return head;
	}

	private startFeed(after: string) {
		this.follow = this.client.follow(
			this.bot(PROFILE.bb),
			{ after },
			{
				event: (e) => this.onEvent(e),
				state: (s) => {
					if (s === "retrying") this.retryingSince ??= this.now();
					else this.retryingSince = null;
					this.setLive(s === "live" ? "live" : s === "retrying" ? "retrying" : "catching_up");
				},
				error: (e) => this.log(`board feed: ${e instanceof Error ? e.message : String(e)}`),
			},
		);
		// Backstop: a feed down for 5 minutes takes a fresh snapshot once it is back.
		this.resnapshot = setInterval(() => {
			if (this.retryingSince !== null && this.now() - this.retryingSince > 300_000) {
				this.retryingSince = this.now();
				void this.snapshot()
					.then(() => {
						// The feed was down: a thread may have changed without a reply event.
						this.taskThreads.clear();
						this.emit({ scopes: ["inbox", "tasks", "config", "tree", "projects"], ids: [] });
					})
					.catch((e) => this.log(`board resnapshot: ${String(e)}`));
			}
		}, 60_000);
		this.resnapshot.unref?.();
	}

	close() {
		this.follow?.stop();
		this.follow = null;
		if (this.resnapshot) clearInterval(this.resnapshot);
		this.setLive("offline");
	}

	/** For tests: drop the SSE connection; it resumes from its cursor. */
	reconnectFeed() {
		this.follow?.reconnect();
	}
	get feedCursor(): string | null {
		return this.follow?.cursor ?? null;
	}

	get live(): Live {
		return this.state;
	}
	private setLive(s: Live) {
		if (this.state === s) return;
		this.state = s;
		this.emit({ scopes: [], ids: [] });
	}

	onChange(fn: (c: Change & { live: Live }) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
	private emit(c: Change) {
		for (const fn of this.listeners) {
			try {
				fn({ ...c, live: this.state });
			} catch (e) {
				this.log(`board listener: ${String(e)}`);
			}
		}
	}

	onEvent(e: WireEvent) {
		if (!e.message) return;
		const c = this.p.apply(e.message, at(e.createdAt));
		const by = (e.payload.by as { actor?: string } | undefined)?.actor ?? e.actor?.id ?? null;
		if (c) this.emit({ ...c, by });
	}

	/**
	 * Apply a view a write returned, so the caller reads its own write at once. `by` is the
	 * writer when the caller says; the message's author isn't, for a label or a task write.
	 */
	private take(m: WireMessage | undefined | null, by: string | null = null) {
		if (!m) return;
		const c = this.p.apply(m);
		if (c) this.emit({ ...c, by });
	}

	/** The actor id of the summarizer's writes. */
	get summaryActor(): string {
		return `${this.principals.bb}+${PROFILE.summary}`;
	}

	bot(profile: string): Identity {
		return { token: this.tokens.bot, profile };
	}
	as(role: "user" | "main" | "orch" | "bot", profile?: string | null): Identity {
		const token =
			role === "user"
				? this.tokens.user
				: role === "main"
					? this.tokens.main
					: role === "orch"
						? this.tokens.orch
						: this.tokens.bot;
		if (!token) throw new UserError(`The ${role} token is not set in the plugin's settings.`);
		return { token, profile: profile ?? null };
	}

	// ---- reads ---------------------------------------------------------------------------------

	entry(id: string): InboxEntry {
		const now = this.now();
		const item = this.p.item(id, now);
		if (item) return { is: "item", item };
		const task = this.p.task(id, now);
		if (!task) throw new UserError(`#${id} is not an item or a task on the board.`);
		const hold = this.p.hold(id, now);
		return hold
			? { is: "hold", hold }
			: { is: "hold", hold: { task, hold: { kind: "none", reason: "" }, createdAt: task.createdAt } };
	}
	item(id: string): Item {
		const item = this.p.item(id, this.now());
		if (!item) throw new UserError(`#${id} is not an item.`);
		return item;
	}
	task(id: string): TaskSummary {
		const task = this.p.task(id, this.now());
		if (!task) throw new UserError(`#${id} is not a task.`);
		return task;
	}

	/** The task page: the thread and its task events merged by position, outcomes and items. */
	async detail(id: string): Promise<TaskDetail> {
		const summary = this.task(id);
		const bot = this.bot(PROFILE.bb);
		const [thread, events] = await Promise.all([
			this.client.allReplies(bot, id),
			this.client.events(bot, { re: id, last: 100 }).catch(() => ({ events: [] as WireEvent[], cursor: "" })),
		]);
		this.take(thread.message);
		const replies = thread.replies.filter((r) => !r.deleted);
		const timeline: TimelineEntry[] = [];
		for (const r of replies) {
			const by = actorOf(r.by, this.principals, this.p.userName);
			const isUser = r.by.principal === this.principals.user;
			timeline.push({
				is: "reply",
				messageId: r.id,
				by,
				at: createdAtOf(r),
				text: prose(r.text),
				labels: visibleLabels(r.labels),
				reactions: reactions(r.reactions, this.principals.user),
				outcome: r.labels[LABEL.outcome] ?? null,
				answer: isUser && decodeAnswerBlock(r) ? decodeAnswer(r, by) : null,
				delivery: decodeDelivery(r.labels),
			});
		}
		for (const e of events.events) {
			if (!e.type.startsWith("task.") || e.type === "task.renewed") continue;
			timeline.push({
				is: "event",
				cursor: e.cursor,
				by: e.actor ? actorOf(e.actor.id, this.principals, e.actor.name) : null,
				at: at(e.createdAt),
				type: e.type,
				text: eventText(e),
			});
		}
		const pos = (x: TimelineEntry) => Number(x.is === "reply" ? x.messageId : x.cursor);
		timeline.sort((a, b) => pos(a) - pos(b));
		const outcomeReplies = replies.filter((r) => r.labels[LABEL.outcome]);
		const labelsById = new Map(outcomeReplies.map((r) => [r.id, r.labels]));
		const outcomes = outcomeReplies
			.map((r) => ({
				messageId: r.id,
				kind: r.labels[LABEL.outcome]!,
				text: prose(r.text),
				thread: r.labels[LABEL.outcomeThread] ?? null,
				by: actorOf(r.by, this.principals),
				at: createdAtOf(r),
			}))
			.reverse();
		const prompt = replies.find((r) => r.labels[LABEL.prompt] !== undefined);
		const summaryReply = replies.find((r) => r.labels[LABEL.summary] !== undefined);
		return {
			task: summary,
			description: decodeTaskText(thread.message.text).description,
			prompt: prompt
				? {
						text: prose(prompt.text),
						thread: /^thr_/.test(prompt.labels[LABEL.prompt] ?? "") ? prompt.labels[LABEL.prompt]! : null,
					}
				: null,
			summary: summaryReply
				? { text: prose(summaryReply.text), at: at(summaryReply.editedAt ?? summaryReply.createdAt) }
				: null,
			timeline,
			outcomes,
			history: taskHistory(
				outcomes,
				(messageId) => labelsById.get(messageId) ?? {},
				summary.threads
					.filter((t) => t.as === "worker")
					.map((t) => ({ thread: t.thread, startedAt: this.p.threads.startedAt?.(t.thread) ?? null })),
			),
			items: this.p.itemsOfTask(id, this.now()),
			materials: this.p.taskMaterials(thread.message, replies),
		};
	}

	/** The materials of an item (from the projection) or a work task (its whole thread, from OB). */
	async materials(id: string): Promise<Material[]> {
		if (this.p.isItem(id)) return this.item(id).materials;
		if (!this.p.isWorkTask(id)) throw new UserError(`#${id} is not an item or a task on the board.`);
		const thread = await this.taskThread(id);
		return this.p.taskMaterials(thread.message, thread.replies);
	}

	private taskThread(id: string): Promise<{ message: WireMessage; replies: WireMessage[] }> {
		const rev = `${this.p.roots.get(id)?.version ?? 0}:${this.p.threadRev.get(id) ?? 0}`;
		const hit = this.taskThreads.get(id);
		if (hit?.rev === rev) return hit.thread;
		const thread = this.ui.allReplies(this.bot(PROFILE.bb), id);
		thread.catch(() => {
			if (this.taskThreads.get(id)?.thread === thread) this.taskThreads.delete(id);
		});
		this.taskThreads.delete(id);
		this.taskThreads.set(id, { rev, thread });
		if (this.taskThreads.size > MAX_TASK_THREADS) this.taskThreads.delete(this.taskThreads.keys().next().value!);
		return thread;
	}

	/**
	 * An attachment, streamed from OB with the plugin's token, only when the item or task `on`
	 * offers it as a material: the route serves nothing else, and never a credential-like name.
	 */
	async attachment(
		on: string,
		attachmentId: string,
		range: string | null,
		signal?: AbortSignal,
	): Promise<{ res: Response; name: string; type: string }> {
		const offered = offeredAttachment(await this.materials(on), attachmentId);
		if (!offered) throw new UserError("That file isn't one of this item's or task's materials.");
		const res = await this.client.download(this.bot(PROFILE.bb), attachmentId, range, signal);
		return { res, name: offered.name, type: offered.type };
	}

	// ---- the user's writes (the user's token) --------------------------------------------------

	/**
	 * Answer an item or a held work task: the user's reply (words, then a bb.answer block), then
	 * unblock, both as the user, ids ui-<clientId>-1. Validated before any write. A retry after
	 * success finds the reply it already posted and changes nothing.
	 */
	async answer(input: AnswerRequest): Promise<InboxEntry> {
		const root = this.p.roots.get(input.id);
		if (!root?.task) throw new UserError(`#${input.id} is not on the board.`);
		const replyId = ID.ui(input.clientId, 1);
		if (root.task.state !== "blocked") {
			const already = await this.ui.posted(this.user, replyId);
			if (already) {
				this.take(already);
				return this.entry(input.id);
			}
			throw new UserError(answeredText(root));
		}
		const words = this.check(root, input);
		const block: AnswerBlock = {
			action: input.action,
			...(input.option !== undefined ? { option: input.option } : {}),
			...(input.action === "pick" &&
			input.option !== undefined &&
			this.p.item(input.id, this.now())?.ask.pick === input.option
				? { tookPick: true }
				: {}),
		};
		this.take(await this.ui.post(this.user, { re: input.id, text: encodeAnswerText(words, block), id: replyId }));
		this.take((await this.ui.unblock(this.user, input.id)).task);
		return this.entry(input.id);
	}

	/** The words a person reads for an answer. Throws, writing nothing, when the answer doesn't fit. */
	private check(root: WireMessage, input: AnswerRequest): string {
		const text = input.text?.trim() ?? "";
		refuseAnswerBlock(text);
		const with_ = (lead: string) => [lead, text].filter(Boolean).join("\n\n");
		if (isTaskChannel(root.channel)) {
			if (!["looks_good", "text", "done", "approve", "deny"].includes(input.action))
				throw new UserError(`A held task takes Looks good, Done or a reply, not ${input.action}.`);
			if (input.action === "text" && !text) throw new UserError("Write a reply first.");
			return input.action === "text" ? text : with_(WORDS[input.action]);
		}
		const item = this.item(root.id);
		const ask = item.ask;
		if (ask.needsOutput && takesOutput(input.action) && !text)
			throw new UserError("Paste the output first: this item needs it back.");
		switch (input.action) {
			case "pick": {
				const o = input.option;
				if (o === undefined || !ask.options[o]) throw new UserError("Pick one of the options.");
				return with_(`${ask.options[o]!.label}${ask.pick === o ? " (your pick)" : ""}`);
			}
			case "text":
				if (!text) throw new UserError("Write an answer first.");
				return text;
			case "approve":
			case "deny":
				if (ask.kind !== "approval") throw new UserError("Only approvals take approve or deny.");
				return with_(WORDS[input.action]);
			case "done":
				if (ask.kind === "secret") throw new UserError("Add the values in bb secrets, then mark it added.");
				return with_(WORDS.done);
			case "looks_good":
				return with_(WORDS.looks_good);
			case "retry":
				if (ask.kind !== "failed") throw new UserError("Only failures take Retry.");
				return with_(WORDS.retry);
			case "agent":
				if (!ask.agentCanRun) throw new UserError("The filer didn't allow an agent to do this one.");
				return with_(WORDS.agent);
			case "secret_added":
				if (ask.kind !== "secret") throw new UserError("Only secret items take that.");
				return with_(WORDS.secret_added);
		}
	}

	/** Dismiss an item: the user's reply with {action: dismiss}, then cancel it. */
	async dismiss(id: string, reason: string | null, clientId: string): Promise<InboxEntry> {
		const root = this.p.roots.get(id);
		if (!root?.task || !isInboxChannel(root.channel)) throw new UserError(`#${id} is not an item.`);
		const why = reason?.trim() || "Dismissed without a reason.";
		await this.endWith(root, clientId, "dismiss", why);
		return this.entry(id);
	}

	/** Cancel a work task: the user's reply with {action: cancel}, then cancel it. */
	async cancelTask(id: string, reason: string | null, clientId: string): Promise<TaskSummary> {
		const root = this.p.roots.get(id);
		if (!root?.task || !isTaskChannel(root.channel)) throw new UserError(`#${id} is not a work task.`);
		await this.endWith(root, clientId, "cancel", reason?.trim() || "Cancelled without a reason.");
		return this.task(id);
	}

	private async endWith(root: WireMessage, clientId: string, action: "dismiss" | "cancel", reason: string) {
		refuseAnswerBlock(reason);
		const replyId = ID.ui(clientId, 1);
		const state = root.task!.state;
		if (state === "completed" || state === "canceled") {
			const already = await this.ui.posted(this.user, replyId);
			if (already) return void this.take(already);
			throw new UserError(answeredText(root));
		}
		const lead = action === "dismiss" ? "Dismissed" : "Cancelled";
		this.take(
			await this.ui.post(this.user, {
				re: root.id,
				text: encodeAnswerText(`${lead}: ${reason}`, { action }),
				id: replyId,
			}),
		);
		try {
			this.take((await this.ui.cancel(this.user, root.id, oneLine(reason, 1000))).task);
		} catch (error) {
			if (!isObError(error, "task_finished")) throw error;
		}
	}

	/** A message about a task or an item: a plain reply by the user. The notifier delivers it. */
	async message(rootId: string, text: string, clientId: string): Promise<void> {
		const root = this.p.roots.get(rootId);
		if (!root) throw new UserError(`#${rootId} is not on the board.`);
		if (isInboxChannel(root.channel)) throw new UserError(`#${rootId} is an Inbox item: answer it from its card.`);
		this.take(await this.freeText(this.user, { re: rootId, text, id: ID.ui(clientId, 1) }));
	}

	/**
	 * Words the user writes outside answer(): a reply on the Board page, a message to a task, the
	 * standing orders. Only answer() and the dismiss and cancel writes carry a bb.answer block,
	 * after checking their own words with refuseAnswerBlock, so any other path that posts one would
	 * answer around them.
	 */
	private freeText(who: Identity, body: Parameters<ObClient["post"]>[1]): Promise<WireMessage> {
		refuseAnswerBlock(body.text);
		return this.ui.post(who, body);
	}

	/** A label, not a state: nothing wakes it, it stops applying on its own. */
	async snooze(id: string, until: number | "change"): Promise<InboxEntry> {
		const root = this.p.roots.get(id);
		if (!root) throw new UserError(`#${id} is not on the board.`);
		this.take(await this.ui.label(this.user, id, { set: { [LABEL.snooze]: encodeSnooze(until, root.revision) } }));
		return this.entry(id);
	}
	async unsnooze(id: string): Promise<InboxEntry> {
		if (!this.p.roots.has(id)) throw new UserError(`#${id} is not on the board.`);
		this.take(await this.ui.label(this.user, id, { unset: [LABEL.snooze] }));
		return this.entry(id);
	}

	// ---- registry ------------------------------------------------------------------------------

	/** A bb project's registry root, made when missing (as the plugin), with a fresh prefix, slug and color. */
	async ensureProject(projectId: string, name: string): Promise<Project> {
		const have = this.p.projectById.get(projectId);
		if (have) return have;
		const prefixes = new Set([...this.p.projectById.values()].map((p) => p.prefix));
		const slugs = new Set([...this.p.projectById.values()].map((p) => p.slug));
		const prefix = defaultPrefix(name, prefixes);
		const slug = slugFor(prefix, slugs);
		const color = PALETTE[this.p.projectById.size % PALETTE.length]!;
		this.take(
			await this.client.post(this.bot(PROFILE.bb), {
				channel: CHANNEL.projects,
				text: name,
				labels: projectLabels({ projectId, slug, prefix, color }),
				id: ID.project(projectId),
			}),
		);
		const made = this.p.projectById.get(projectId);
		if (!made) throw new Error(`registry root for ${projectId} did not land`);
		return made;
	}

	/**
	 * Registry edits as the user. The orchestrator change is conditional when the caller says
	 * what it saw: if {orch: <seen>}, so the user and Main can't overwrite each other blind.
	 */
	async setProject(
		projectId: string,
		name: string,
		patch: { prefix?: string; color?: string; orchestrator?: ThreadId | null; expectOrchestrator?: ThreadId | null },
	): Promise<Project> {
		const p = await this.ensureProject(projectId, name);
		const set: Record<string, string> = {};
		const unset: string[] = [];
		if (patch.prefix && patch.prefix !== p.prefix) {
			if ([...this.p.projectById.values()].some((q) => q.prefix === patch.prefix && q.projectId !== projectId))
				throw new UserError(`${patch.prefix} is another project's prefix.`);
			set[LABEL.prefix] = patch.prefix;
		}
		if (patch.color) set[LABEL.color] = patch.color.toLowerCase();
		if (patch.orchestrator !== undefined) {
			if (patch.orchestrator) set[LABEL.orch] = patch.orchestrator;
			else unset.push(LABEL.orch);
		}
		if (!Object.keys(set).length && !unset.length) return p;
		try {
			this.take(
				await this.ui.label(this.user, p.registryId, {
					...(Object.keys(set).length ? { set } : {}),
					...(unset.length ? { unset } : {}),
					...(patch.expectOrchestrator !== undefined ? { if: { [LABEL.orch]: patch.expectOrchestrator } } : {}),
				}),
			);
		} catch (error) {
			if (isObError(error, "label_conflict"))
				throw new UserError("Someone changed this project's orchestrator since you looked. Reload and try again.");
			throw error;
		}
		return this.p.projectById.get(projectId)!;
	}

	/** The plugin's own registry writes: a summarizer thread it spawned. */
	async setSummarizer(projectId: string, thread: ThreadId | null) {
		const p = this.p.projectById.get(projectId);
		if (!p) return;
		this.take(
			await this.client.label(
				this.bot(PROFILE.bb),
				p.registryId,
				thread ? { set: { [LABEL.summarizer]: thread } } : { unset: [LABEL.summarizer] },
			),
		);
	}

	private async configRoot(): Promise<WireMessage> {
		if (this.p.config) return this.p.config;
		const m = await this.ui.post(this.user, {
			channel: CHANNEL.config,
			text: "bb Tasks configuration",
			id: ID.config,
		});
		this.take(m);
		return this.p.config ?? m;
	}

	/** bb/config, as the user: no bot can write it, so only the user assigns Main and models. */
	async setConfig(patch: {
		main?: ThreadId | null;
		mainModel?: ModelChoice | null;
		summaryModel?: ModelChoice | null;
		setupDone?: boolean;
	}): Promise<Config> {
		const root = await this.configRoot();
		const set: Record<string, string> = {};
		const unset: string[] = [];
		if (patch.main !== undefined) {
			if (patch.main) set[LABEL.main] = patch.main;
			else unset.push(LABEL.main);
		}
		if (patch.mainModel !== undefined) set[LABEL.mainModel] = encodeModel(patch.mainModel);
		if (patch.summaryModel !== undefined) set[LABEL.summaryModel] = encodeModel(patch.summaryModel);
		if (patch.setupDone !== undefined) {
			if (patch.setupDone) set[LABEL.setup] = "done";
			else unset.push(LABEL.setup);
		}
		if (Object.keys(set).length || unset.length)
			this.take(
				await this.ui.label(this.user, root.id, {
					...(Object.keys(set).length ? { set } : {}),
					...(unset.length ? { unset } : {}),
				}),
			);
		return this.p.configView();
	}

	async ordersRoot(): Promise<WireMessage> {
		if (this.p.ordersRoot) return this.p.ordersRoot;
		const m = await this.ui.post(this.user, { channel: CHANNEL.orders, text: "Standing orders", id: ID.orders });
		this.take(m);
		return this.p.ordersRoot ?? m;
	}

	/** A new full version of the standing orders. `after` is the version edited; a stale write fails. */
	async postOrders(text: string, after: string | null, clientId: string): Promise<Config> {
		const root = await this.ordersRoot();
		// A retry of a post that landed answers what it wrote, stale or not.
		const landed = await this.ui.posted(this.user, ID.ui(clientId, 1));
		if (landed) {
			this.take(landed);
			return this.p.configView();
		}
		const newest = this.p.orders;
		if (after === null && newest)
			throw new UserError("The standing orders changed since you opened them. Reload and edit again.");
		try {
			this.take(
				await this.freeText(this.user, {
					re: root.id,
					text,
					id: ID.ui(clientId, 1),
					...(after ? { after } : {}),
				}),
			);
		} catch (error) {
			if (isObError(error, "newer_message", "invalid_after"))
				throw new UserError("The standing orders changed since you opened them. Reload and edit again.");
			throw error;
		}
		return this.p.configView();
	}

	// ---- bb's writes (the bot token) -----------------------------------------------------------

	/**
	 * The notifier calls this before it wakes anyone: make OB match the reply's intent, in case
	 * the UI's second write never landed. As bb-tasks+<watcher>, so it never matches the watcher
	 * that asked.
	 */
	async ensureState(rootId: string, intent: Intent, watcher: Watcher, c = this.client): Promise<void> {
		if (intent.to === "none") return;
		const root = this.p.roots.get(rootId);
		const state = root?.task?.state;
		if (!state) return;
		const who = this.bot(watcher);
		try {
			if (intent.to === "unblock" && state === "blocked") this.take((await c.unblock(who, rootId)).task);
			if (intent.to === "cancel" && state !== "completed" && state !== "canceled")
				this.take((await c.cancel(who, rootId, oneLine(intent.reason, 1000))).task);
		} catch (error) {
			if (!isObError(error, "task_finished")) throw error;
		}
	}

	/** The notifier's receipt, as labels on the reply that triggered the delivery. */
	async recordDelivery(
		replyId: string,
		watcher: Watcher,
		d: { status: DeliveryStatus; thread: ThreadId | null; error?: string | null },
		c = this.client,
	) {
		const { set, unset } = deliveryLabels({ ...d, at: this.now() });
		this.take(await c.label(this.bot(watcher), replyId, { set, unset }));
	}

	/** The reply as OB has it now (the notifier reads receipts before it sends). */
	async fetchMessage(id: string, c = this.client): Promise<WireMessage> {
		return c.message(this.bot(PROFILE.bb), id);
	}

	/**
	 * File an item bb raised (a failure, a native approval or question) as bb-tasks+bb, under the
	 * same schema and rules as agents' items. Idempotent on the origin.
	 */
	async fileBbItem(input: {
		slug: string;
		ask: AskInput;
		details: string | null;
		origin: BbOrigin;
		task: string | null;
		source: ThreadId;
	}): Promise<string> {
		const id =
			input.origin.is === "native"
				? ID.native(input.origin.interaction)
				: ID.failure(input.origin.thread, input.origin.seq);
		const res = await this.client.createTask(this.bot(PROFILE.bb), {
			channel: CHANNEL.inbox(input.slug),
			text: encodeAskText(input.ask, input.details),
			labels: { ...itemLabels({ task: input.task, source: input.source }), ...bbOriginLabels(input.origin) },
			id,
			hold: { kind: input.ask.kind, reason: oneLine(input.ask.ask, 1000) },
		});
		this.take(res.task);
		return res.task.id;
	}

	/** bb's own item is over: unblock if needed, claim, complete with a result. */
	async settleBbItem(itemId: string, result: string): Promise<void> {
		const who = this.bot(PROFILE.bb);
		let root = this.p.roots.get(itemId);
		if (!root?.task || root.task.state === "completed" || root.task.state === "canceled") return;
		try {
			if (root.task.state === "blocked") {
				this.take((await this.client.unblock(who, itemId)).task);
				root = this.p.roots.get(itemId)!;
			}
			const token = claimToken(`settle-${itemId}-${root.task!.epoch}`);
			const claimed = await this.client.claim(who, itemId, { lease: 60, token });
			this.take(claimed.task);
			this.take(
				(
					await this.client.complete(who, itemId, {
						epoch: claimed.claim.epoch,
						token: claimed.claim.token,
						result: oneLine(result, 1000),
					})
				).task,
			);
		} catch (error) {
			if (!isObError(error, "task_finished")) throw error;
		}
	}

	/** Cancel bb's own item: the interaction or failure went away on its own. */
	async withdrawBbItem(itemId: string, reason: string): Promise<void> {
		const root = this.p.roots.get(itemId);
		if (!root?.task || root.task.state === "completed" || root.task.state === "canceled") return;
		try {
			this.take((await this.client.cancel(this.bot(PROFILE.bb), itemId, oneLine(reason, 1000))).task);
		} catch (error) {
			if (!isObError(error, "task_finished")) throw error;
		}
	}

	/** Status labels the plugin keeps on an item it follows (bb's secret form), as bb-tasks+bb. */
	async labelItem(itemId: string, labels: { set: Record<string, string>; unset: string[] }): Promise<void> {
		this.take(
			await this.client.label(this.bot(PROFILE.bb), itemId, {
				set: labels.set,
				...(labels.unset.length ? { unset: labels.unset } : {}),
			}),
		);
	}

	/** Link a bb thread to a work task as bb-tasks+work. The same value twice writes nothing. */
	async link(taskId: string, thread: ThreadId, as: "worker" | "owner"): Promise<void> {
		const root = this.p.roots.get(taskId);
		if (!root || root.labels[LABEL.link(thread)] === as) return;
		this.take(await this.client.label(this.bot(PROFILE.work), taskId, { set: { [LABEL.link(thread)]: as } }));
	}

	/** The summarizer's output: an outcome reply as bb-tasks+summary. */
	async outcome(
		taskId: string,
		input: { kind: string; text: string; thread: ThreadId | null; id: string },
	): Promise<void> {
		this.take(
			await this.client.post(this.bot(PROFILE.summary), {
				re: taskId,
				text: input.text,
				labels: { [LABEL.outcome]: input.kind, ...(input.thread ? { [LABEL.outcomeThread]: input.thread } : {}) },
				id: input.id,
			}),
			this.summaryActor,
		);
	}

	/**
	 * A message that waited in bb's queue reached its thread: one `queue` outcome on the task, as
	 * bb-tasks+queue, keyed on bb's queued message id so a replay writes nothing twice.
	 */
	async queueOutcome(
		taskId: string,
		input: { queuedMessageId: string; text: string; thread: ThreadId; labels: Record<string, string> },
	): Promise<void> {
		this.take(
			await this.client.post(this.bot(PROFILE.queue), {
				re: taskId,
				text: input.text,
				labels: { ...input.labels, [LABEL.outcome]: QUEUE_OUTCOME, [LABEL.outcomeThread]: input.thread },
				id: ID.queue(input.queuedMessageId),
			}),
			this.queueActor,
		);
	}

	/** The actor id of queue outcomes. The summarizer skips them, like its own writes. */
	get queueActor(): string {
		return `${this.principals.bb}+${PROFILE.queue}`;
	}

	/** One summary reply per task, edited in place. */
	async setSummary(taskId: string, text: string): Promise<void> {
		const who = this.bot(PROFILE.summary);
		const m = await this.client.post(who, {
			re: taskId,
			text,
			labels: { [LABEL.summary]: "ai" },
			id: ID.summary(taskId),
		});
		if (prose(m.text) !== text.trim()) this.take(await this.client.edit(who, m.id, { text }), this.summaryActor);
		else this.take(m, this.summaryActor);
	}

	// ---- the generic Board page (fetched; any channel) -----------------------------------------

	async channels(): Promise<BoardChannel[]> {
		const out: BoardChannel[] = [];
		let after: string | undefined;
		for (let i = 0; i < 20; i++) {
			const page = await this.ui.channels(this.user, { limit: 500, after });
			// OB's channel list carries no time; the Board page shows the threads count.
			for (const c of page.channels) out.push({ name: c.path, threads: c.threads ?? 0, lastAt: null });
			if (!page.next) break;
			after = page.next;
		}
		return out;
	}

	async threads(channel: string, before?: string): Promise<{ rows: BoardRow[]; more: string | null }> {
		const page = await this.ui.threads(this.user, { channel, limit: 50, before });
		return { rows: page.threads.reverse().map((s) => this.row(s.message, s.replies)), more: page.older ?? null };
	}

	async boardThread(id: string): Promise<{ root: BoardRow; replies: BoardRow[] }> {
		const t = await this.ui.allReplies(this.user, id);
		return {
			root: this.row(t.message, t.replies.length),
			replies: t.replies.filter((r) => !r.deleted).map((r) => this.row(r, 0)),
		};
	}

	async reply(re: string, text: string, clientId: string): Promise<BoardRow> {
		const m = await this.freeText(this.user, { re, text, id: ID.ui(clientId, 1) });
		this.take(m);
		return this.row(m, 0);
	}
	async react(id: string, emoji: string, on: boolean): Promise<BoardRow> {
		const m = await this.ui.react(this.user, id, emoji, !on);
		this.take(m);
		return this.row(m, 0);
	}
	async setLabels(id: string, set?: Record<string, string>, unset?: string[]): Promise<BoardRow> {
		const m = await this.ui.label(this.user, id, {
			...(set && Object.keys(set).length ? { set } : {}),
			...(unset?.length ? { unset } : {}),
		});
		this.take(m);
		return this.row(m, 0);
	}

	row(m: WireMessage, replies: number): BoardRow {
		const isRoot = !m.re || m.re === m.id;
		return {
			id: m.id,
			channel: m.channel,
			by: actorOf(m.by, this.principals, m.author?.name),
			text: prose(m.text) || m.text,
			labels: m.labels,
			reactions: reactions(m.reactions, this.principals.user),
			replies,
			at: at(m.createdAt),
			editedAt: m.editedAt ? at(m.editedAt) : null,
			task: m.task
				? {
						state: m.task.state,
						hold: m.task.blocked ? { kind: m.task.blocked.kind ?? "blocked", reason: m.task.blocked.reason } : null,
					}
				: null,
			opens:
				isRoot && m.task
					? isInboxChannel(m.channel)
						? { item: m.id }
						: isTaskChannel(m.channel)
							? { task: m.id }
							: null
					: null,
		};
	}
}

function reactions(r: Record<string, string[]>, me: string): Reaction[] {
	return Object.entries(r ?? {}).map(([name, actors]) => ({
		emoji: emojiOf(name),
		count: actors.length,
		mine: actors.some((a) => a === me || a.startsWith(`${me}+`)),
	}));
}

function visibleLabels(labels: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(labels).filter(([k]) => !HIDDEN_LABEL.test(k)));
}

function answeredText(root: WireMessage): string {
	const s = root.task?.state;
	if (s === "completed") return "This one is resolved already.";
	if (s === "canceled") return "This one was dismissed already.";
	return "This one was answered already.";
}

function eventText(e: WireEvent): string {
	const p = e.payload as Record<string, unknown>;
	const s = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : "");
	switch (e.type) {
		case "task.created":
			return "Created";
		case "task.blocked":
			return `Held${s("kind") ? ` (${s("kind")})` : ""}: ${s("reason")}`;
		case "task.unblocked":
			return "Hold lifted";
		case "task.ready":
			return "Ready";
		case "task.claimed":
			return "Claimed";
		case "task.released":
			return "Released";
		case "task.expired":
			return "Claim ran out";
		case "task.completed":
			return s("result") ? `Done: ${s("result")}` : "Done";
		case "task.failed":
			return `Failed: ${s("reason")}`;
		case "task.canceled":
			return `Cancelled: ${s("reason")}`;
		case "task.reopened":
			return "Reopened";
		case "task.needs_changed":
			return `Waits on ${((p.needs as string[]) ?? []).map((n) => `#${n}`).join(", ") || "nothing"}`;
		case "task.assigned":
			return s("for") ? `Assigned to ${s("for")}` : "Unassigned";
		default:
			return e.type;
	}
}

/** A claim token OB accepts (32 bytes, base64url), the same for the same seed: a retried claim answers itself. */
export function claimToken(seed: string): string {
	return createHash("sha256").update(seed).digest("base64url");
}

export async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (i < items.length) await fn(items[i++]!);
		}),
	);
}

export type { ItemKind };
