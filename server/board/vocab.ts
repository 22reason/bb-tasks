// The one mapping between bb Tasks and open-board (ADR 0001). Nothing else in the plugin
// knows a channel path, a label key, a schema id or a fence. skills/bb-board/SKILL.md tells
// agents the same conventions in words; server/board/vocab.test.ts keeps the two in step.
//
//   channel        holds                                               written by
//   bb/config      one root: Main, models, setup                       the user only
//   bb/orders      one root; each reply a full version, newest wins    the user, Main
//   bb/projects    one root per bb project; its labels are the registry the user, Main (orch), the plugin
//   tasks/<slug>   work tasks (roots are tasks, numbered per channel)  orchestrators, Main
//   inbox/<slug>   items: tasks created held with a bb.ask@1 block     orchestrators, Main, the plugin
//   inbox/main     Main's items that belong to no project              Main

import { findBlocks, withoutBlocks } from "./blocks";
import { splitBody } from "../../shared/steps";
import {
	ANSWER_ACTIONS,
	type Actor,
	type Answer,
	type AnswerAction,
	type Ask,
	type BbOrigin,
	type Config,
	type Delivery,
	type DeliveryStatus,
	type Evidence,
	ITEM_KINDS,
	type ItemKind,
	type ModelChoice,
	type Orders,
	needsOutput,
	type ObState,
	type Project,
	type Slug,
	type Snooze,
	type Step,
	type ThreadId,
} from "../../shared/model";

export const DEFAULT_BOARD = "bb";

export const CHANNEL = {
	config: "bb/config",
	orders: "bb/orders",
	projects: "bb/projects",
	tasksTree: "tasks/",
	inboxTree: "inbox/",
	tasks: (slug: Slug) => `tasks/${slug}`,
	inbox: (slug: Slug | "main") => `inbox/${slug}`,
} as const;

export const SCHEMA = { ask: "bb.ask@1", legacyAsk: "bb.legacy-ask@1", answer: "bb.answer@1" } as const;
export type SchemaId = (typeof SCHEMA)[keyof typeof SCHEMA];

/** Profiles the plugin writes under. inbox and work are also its watcher ids. */
export const PROFILE = { inbox: "inbox", work: "work", bb: "bb", summary: "summary", queue: "queue" } as const;

export const LABEL = {
	/** OB's per-channel number on task roots (rule root.number). */
	number: "board.number",
	/** Work task roots: one key per linked bb thread, value worker | owner. */
	linkPrefix: "thread.",
	link: (thread: ThreadId) => `thread.${thread}`,
	// item roots, set by the filer
	task: "task",
	source: "source",
	due: "due",
	wake: "wake",
	/** Item and task roots, and replies: the bb machine that holds the files they name (main, laptop). */
	host: "host",
	// item roots, set by the user
	snooze: "snooze",
	// item roots, set by the plugin on its own items (honored only when the plugin owns the item)
	nativeThread: "native.thread",
	nativeInteraction: "native.interaction",
	nativeForm: "native.form",
	failureThread: "failure.thread",
	failureRequest: "failure.request",
	failureSeq: "failure.seq",
	// receipts on the user's reply, by the notifier
	delivery: "delivery",
	deliveryThread: "delivery.thread",
	deliveryAt: "delivery.at",
	deliveryError: "delivery.error",
	deliveryTries: "delivery.tries",
	// replies in a work task's thread
	outcome: "outcome",
	outcomeThread: "thread",
	summary: "summary",
	prompt: "prompt",
	// registry roots in bb/projects
	project: "project",
	slug: "slug",
	prefix: "prefix",
	color: "color",
	orch: "orch",
	summarizer: "summarizer",
	// the config root in bb/config
	main: "main",
	mainModel: "main.model",
	summaryModel: "summary.model",
	setup: "setup",
	// migration
	migAt: "mig.at",
	migId: "mig.id",
	/** "1" on the cancelled task the import files to fill a gap in the old numbering. Lists hide it. */
	migGap: "mig.gap",
	/** The old plugin's summarizer thread, kept as history. This plugin never drives it. */
	migSummarizer: "mig.summarizer",
} as const;

/** Labels that are plumbing, not something a person set. The UI hides them from chips. */
export const HIDDEN_LABEL = /^(thread\.|delivery|native\.|failure\.|secret\.|mig\.|queue\.|snooze$|summary$|prompt$|board\.)/;

export const OUTCOME_KINDS = [
	"plan",
	"start",
	"research",
	"build",
	"pr",
	"ask",
	"find",
	"msg",
	"answer",
	"fail",
	"done",
	"merge",
	"deploy",
] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

/** Idempotency ids: one per intent, so a retry after a dropped connection writes nothing twice. */
export const ID = {
	ui: (clientId: string, n: number) => `ui-${clientId}-${n}`,
	failure: (thread: ThreadId, seq: number | null) => `bb-failure-${thread}-${seq ?? "x"}`,
	native: (interaction: string) => `bb-native-${interaction}`,
	mig: (oldId: string, step: string) => `mig-${oldId}-${step}`,
	project: (projectId: string) => `bb-project-${projectId}`,
	config: "bb-setup-config",
	orders: "bb-setup-orders",
	summary: (taskId: string) => `bb-summary-${taskId}`,
	outcome: (taskId: string, hash: string) => `bb-outcome-${taskId}-${hash}`,
	queue: (queuedMessageId: string) => `bb-queue-${queuedMessageId}`,
};

// ---- wire: OB's views, narrowed to what the plugin reads. Never leaves server/. ------------------

export type WireBy = { actor: string; principal: string; profile: string | null };
export type WireTask = {
	state: ObState;
	owner: string;
	by: string;
	for: string | null;
	needs: string[];
	epoch: number;
	claim: { actor: string; until: string } | null;
	blocked: { kind: string | null; reason: string } | null;
	result: string | null;
	reason: string | null;
};
export type WireBlock = { schema: string; version: number; data: Record<string, unknown> };
export type WireMessage = {
	id: string;
	channel: string;
	text: string;
	re: string | null;
	thread?: string;
	labels: Record<string, string>;
	reactions: Record<string, string[]>;
	by: WireBy;
	createdAt: string;
	editedAt: string | null;
	deleted: boolean;
	version: number;
	revision: number;
	blocks: WireBlock[];
	/** OB files on the message: names and types as OB keeps them. */
	attachments?: { id: string; name: string; type: string; size: number }[];
	author?: { kind: string; handle: string; name: string };
	task?: WireTask;
};
export type WireActor = { id: string; kind: string; handle: string; name: string };
export type WireEvent = {
	cursor: string;
	type: string;
	createdAt: string;
	payload: Record<string, unknown>;
	message?: WireMessage;
	actor?: WireActor;
};
export type WireSummary = { message: WireMessage; replies: number; last: WireMessage | null };

/** Principal ids, from GET /me of each token. */
export type Principals = { user: string; main: string; orch: string; bb: string };

export const DEFAULT_PRINCIPALS: Principals = {
	user: "ob:user:me",
	main: "ob:bot:bb-main",
	orch: "ob:bot:bb-orch",
	bb: "ob:bot:bb-tasks",
};

// ---- small readers ----------------------------------------------------------------------------

const ms = (iso: string | undefined | null): number | null => {
	if (!iso) return null;
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : null;
};
export const at = (iso: string): number => ms(iso) ?? 0;

/** "ob:bot:bb-orch+lin" -> { principal: "ob:bot:bb-orch", profile: "lin" }. */
export function splitActor(actorId: string): { principal: string; profile: string | null } {
	const plus = actorId.indexOf("+");
	return plus < 0
		? { principal: actorId, profile: null }
		: { principal: actorId.slice(0, plus), profile: actorId.slice(plus + 1) };
}

export function actorOf(
	by: { principal: string; profile: string | null } | string,
	principals: Principals,
	name?: string,
): Actor {
	const { principal, profile } = typeof by === "string" ? splitActor(by) : by;
	if (principal === principals.user) return { is: "user", name: name ?? principal.replace(/^ob:user:/, "") };
	if (principal === principals.main) return { is: "main" };
	if (principal === principals.orch && profile) return { is: "orchestrator", slug: profile };
	if (principal === principals.bb) return { is: "bb", profile };
	const id = profile ? `${principal}+${profile}` : principal;
	return { is: "other", actorId: id, name: name ?? id };
}

/** `tasks/lin` or `inbox/lin` -> "lin"; `inbox/main` -> "main"; anything else -> null. */
export function slugOf(channel: string): Slug | null {
	const m = /^(?:tasks|inbox)\/([a-z0-9][a-z0-9_-]*)$/.exec(channel);
	return m ? m[1]! : null;
}
export const isTaskChannel = (channel: string) => channel.startsWith(CHANNEL.tasksTree);
export const isInboxChannel = (channel: string) => channel.startsWith(CHANNEL.inboxTree);

export function numberOf(m: WireMessage): number | null {
	const raw = m.labels[LABEL.number] ?? (m.task as { number?: number } | undefined)?.number;
	const n = Number(raw);
	return raw !== undefined && Number.isInteger(n) && n > 0 ? n : null;
}

/** Original time for imported records, else OB's. */
export function createdAtOf(m: WireMessage): number {
	return ms(m.labels[LABEL.migAt]) ?? at(m.createdAt);
}

// ---- fences ------------------------------------------------------------------------------------

/** The text with every ```json#... block OB finds taken out, trimmed: what people read. */
export function prose(text: string): string {
	return withoutBlocks(text);
}

/** The schema ids of the blocks OB finds in a text, in order. */
export function fencedSchemas(text: string): string[] {
	return findBlocks(text).map((b) => b.id);
}

export function fence(schema: string, data: unknown): string {
	return `\`\`\`json#${schema}\n${JSON.stringify(data)}\n\`\`\``;
}

export function blockOf(m: WireMessage, ...ids: string[]): { id: string; data: Record<string, unknown> } | null {
	for (const b of m.blocks ?? []) {
		const id = `${b.schema}@${b.version}`;
		if (ids.includes(id)) return { id, data: b.data };
	}
	return null;
}

// ---- tasks -------------------------------------------------------------------------------------

/** Root of a work task: the first line is the title, the rest the description. */
export function decodeTaskText(text: string): { title: string; description: string } {
	const body = prose(text);
	const nl = body.indexOf("\n");
	const first = nl < 0 ? body : body.slice(0, nl);
	return { title: first.replace(/^#+\s*/, "").trim(), description: nl < 0 ? "" : body.slice(nl + 1).trim() };
}
export function encodeTaskText(title: string, description: string): string {
	return description.trim() ? `${title.trim()}\n\n${description.trim()}` : title.trim();
}

export function linksOf(labels: Record<string, string>): { thread: ThreadId; as: "worker" | "owner" }[] {
	const out: { thread: ThreadId; as: "worker" | "owner" }[] = [];
	for (const [k, v] of Object.entries(labels))
		if (k.startsWith(LABEL.linkPrefix) && (v === "worker" || v === "owner"))
			out.push({ thread: k.slice(LABEL.linkPrefix.length), as: v });
	return out;
}

// ---- items -------------------------------------------------------------------------------------

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const optStr = (v: unknown): string | null => (typeof v === "string" && v.length ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * An item root -> Ask. OB checked the block on write; this still reads a legacy block, a root
 * made by hand, or a pick beyond the options sensibly. null: no bb.ask block at all.
 */
export function decodeAsk(root: WireMessage, holdKind?: string | null): Ask | null {
	const block = blockOf(root, SCHEMA.ask, SCHEMA.legacyAsk);
	if (!block) return null;
	const d = block.data;
	const legacy = block.id === SCHEMA.legacyAsk;
	let ask = str(d.ask).trim();
	let why = str(d.why);
	let details: string | null = prose(root.text) || null;
	if (legacy) {
		if (ask.length > 120 || ask.includes("\n")) {
			details = [ask, details].filter(Boolean).join("\n\n");
			const line = ask.split("\n")[0]!;
			ask = line.length > 120 ? `${line.slice(0, 118).trimEnd()}…` : line;
		}
		({ why, details } = splitBody(why, details));
	}
	const options = arr(d.options).map((o) => ({ label: str(obj(o).label), detail: optStr(obj(o).detail) }));
	const pick =
		typeof d.pick === "number" && Number.isInteger(d.pick) && d.pick >= 0 && d.pick < options.length ? d.pick : null;
	const steps: Step[] = arr(d.steps).map((raw) => {
		const s = obj(raw);
		return {
			do: str(s.do),
			where: str(s.where),
			values: arr(s.values).map((v) => ({ label: str(obj(v).label), value: str(obj(v).value) })),
			command: optStr(s.command),
			check: str(s.check),
		};
	});
	const evidence: Evidence[] = arr(d.evidence).map((raw) => {
		const e = obj(raw);
		return {
			label: str(e.label),
			detail: optStr(e.detail),
			url: optStr(e.url),
			thread: optStr(e.thread),
			path: optStr(e.path),
		};
	});
	const s = d.secret ? obj(d.secret) : null;
	const kind = (ITEM_KINDS as readonly string[]).includes(str(d.kind))
		? (str(d.kind) as ItemKind)
		: (ITEM_KINDS as readonly string[]).includes(holdKind ?? "")
			? (holdKind as ItemKind)
			: "question";
	return {
		kind,
		ask,
		why,
		options,
		pick,
		steps,
		needsOutput: needsOutput(d.needsOutput === true, steps),
		agentCanRun: d.agentCanRun === true,
		evidence,
		secret: s
			? {
					names: arr(s.names).map(str),
					writeEnv: optStr(s.writeEnv),
					purpose: optStr(s.purpose),
					thread: optStr(s.thread),
				}
			: null,
		details,
		legacy,
	};
}

/** What an item's filer writes: the block, then Markdown details. */
export type AskInput = {
	kind: ItemKind;
	ask: string;
	why: string;
	options?: { label: string; detail?: string | null }[];
	pick?: number | null;
	steps?: {
		do: string;
		where: string;
		values?: { label: string; value: string }[];
		command?: string | null;
		check: string;
	}[];
	needsOutput?: boolean;
	agentCanRun?: boolean;
	evidence?: {
		label: string;
		detail?: string | null;
		url?: string | null;
		thread?: string | null;
		path?: string | null;
	}[];
	secret?: { names: string[]; writeEnv?: string | null; purpose?: string | null; thread?: string | null } | null;
};

/** Drops null, undefined, "", [] and false, so the block carries only what was said. */
export function compact<T>(value: T): T {
	if (Array.isArray(value)) return value.map(compact) as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v === null || v === undefined || v === "" || v === false) continue;
			if (Array.isArray(v) && v.length === 0) continue;
			out[k] = compact(v);
		}
		return out as T;
	}
	return value;
}

/** The bb.ask block: ask and why always (an empty body is allowed), the rest only when said. */
export function askBlock(input: AskInput): Record<string, unknown> {
	const rest = compact({
		kind: input.kind,
		ask: input.ask,
		why: input.why,
		options: input.options?.map((o) => ({ label: o.label, detail: o.detail })),
		pick: input.pick ?? undefined,
		steps: input.steps?.map((s) => ({
			do: s.do,
			where: s.where,
			values: s.values,
			command: s.command,
			check: s.check,
		})),
		needsOutput: input.needsOutput,
		agentCanRun: input.agentCanRun,
		evidence: input.evidence,
		secret: input.secret,
	}) as Record<string, unknown>;
	return { kind: input.kind, ask: input.ask, why: input.why ?? "", ...rest };
}

export function encodeAskText(input: AskInput, details: string | null, schema: SchemaId = SCHEMA.ask): string {
	const body = fence(schema, askBlock(input));
	return details?.trim() ? `${body}\n\n${details.trim()}` : body;
}

export type ItemLabels = {
	task?: string | null;
	source?: ThreadId | null;
	dueAt?: number | null;
	wake?: ThreadId | null;
};
export function itemLabels(input: ItemLabels): Record<string, string> {
	const out: Record<string, string> = {};
	if (input.task) out[LABEL.task] = input.task;
	if (input.source) out[LABEL.source] = input.source;
	if (input.dueAt) out[LABEL.due] = new Date(input.dueAt).toISOString();
	if (input.wake) out[LABEL.wake] = input.wake;
	return out;
}
export function dueOf(labels: Record<string, string>): number | null {
	return ms(labels[LABEL.due]);
}

/** Labels the plugin set on its own items. Read only when the plugin owns the item: an agent can label, but can't make bb act. */
export function decodeBbOrigin(labels: Record<string, string>): BbOrigin | null {
	const native = labels[LABEL.nativeThread];
	const interaction = labels[LABEL.nativeInteraction];
	if (native && interaction)
		return {
			is: "native",
			thread: native,
			interaction,
			form: labels[LABEL.nativeForm] === "question" ? "question" : "approval",
		};
	const failure = labels[LABEL.failureThread];
	if (failure) {
		const seq = Number(labels[LABEL.failureSeq]);
		return {
			is: "failure",
			thread: failure,
			request: labels[LABEL.failureRequest] ?? null,
			seq: labels[LABEL.failureSeq] !== undefined && Number.isInteger(seq) ? seq : null,
		};
	}
	return null;
}
export function bbOriginLabels(origin: BbOrigin): Record<string, string> {
	if (origin.is === "native")
		return {
			[LABEL.nativeThread]: origin.thread,
			[LABEL.nativeInteraction]: origin.interaction,
			[LABEL.nativeForm]: origin.form,
		};
	return {
		[LABEL.failureThread]: origin.thread,
		...(origin.request ? { [LABEL.failureRequest]: origin.request } : {}),
		...(origin.seq !== null ? { [LABEL.failureSeq]: String(origin.seq) } : {}),
	};
}

// ---- answers -----------------------------------------------------------------------------------

export type AnswerBlock = { action: AnswerAction; option?: number; tookPick?: boolean };

/** The user's reply: words first (what any Board client shows), then the block (what the notifier reads). */
export function encodeAnswerText(words: string, block: AnswerBlock): string {
	return `${words.trim()}\n\n${fence(SCHEMA.answer, compact(block))}`;
}

/**
 * The answer block on a reply: the last one, since encodeAnswerText puts the plugin's own block
 * after the user's words.
 */
export function decodeAnswerBlock(m: WireMessage): AnswerBlock | null {
	const b = [...(m.blocks ?? [])].reverse().find((x) => `${x.schema}@${x.version}` === SCHEMA.answer);
	if (!b) return null;
	const action = str(b.data.action);
	if (!(ANSWER_ACTIONS as readonly string[]).includes(action)) return null;
	return {
		action: action as AnswerAction,
		...(typeof b.data.option === "number" ? { option: b.data.option } : {}),
		...(b.data.tookPick === true ? { tookPick: true } : {}),
	};
}

/** A reply by the user. With a bb.answer block it is that action; a plain reply (OB's UI, vb) reads as "text". */
export function decodeAnswer(reply: WireMessage, by: Actor): Answer {
	const block = decodeAnswerBlock(reply);
	return {
		action: block?.action ?? "text",
		option: block?.option ?? null,
		tookPick: block?.tookPick ?? false,
		text: prose(reply.text),
		by,
		at: at(reply.createdAt),
		messageId: reply.id,
	};
}

// ---- delivery receipts ---------------------------------------------------------------------------

export const DELIVERY_STATUSES: readonly DeliveryStatus[] = [
	"sending",
	"started",
	"queued",
	"steered",
	"dispatched",
	"cancelled",
	"failed",
	"skipped",
];
/** A reply with one of these is not sent again. failed and sending are not final. */
export const FINAL_DELIVERY: readonly DeliveryStatus[] = [
	"started",
	"queued",
	"steered",
	"dispatched",
	"cancelled",
	"skipped",
];

export function decodeDelivery(labels: Record<string, string>): Delivery | null {
	const status = labels[LABEL.delivery] as DeliveryStatus | undefined;
	if (!status || !DELIVERY_STATUSES.includes(status)) return null;
	return {
		status,
		thread: labels[LABEL.deliveryThread] ?? null,
		at: ms(labels[LABEL.deliveryAt]) ?? 0,
		error: labels[LABEL.deliveryError] ?? null,
	};
}
export function deliveryLabels(d: {
	status: DeliveryStatus;
	thread: ThreadId | null;
	at: number;
	error?: string | null;
}): {
	set: Record<string, string>;
	unset: string[];
} {
	const set: Record<string, string> = { [LABEL.delivery]: d.status, [LABEL.deliveryAt]: new Date(d.at).toISOString() };
	const unset: string[] = [];
	if (d.thread) set[LABEL.deliveryThread] = d.thread;
	else unset.push(LABEL.deliveryThread);
	if (d.error) set[LABEL.deliveryError] = clip(d.error, 256);
	else unset.push(LABEL.deliveryError);
	return { set, unset };
}

// ---- snooze --------------------------------------------------------------------------------------

export function decodeSnooze(value: string | undefined): Snooze | null {
	if (!value) return null;
	const m = /^(change|\d{4}-\d{2}-\d{2}T[^@]+)@r(\d+)$/.exec(value);
	if (!m) return null;
	const until = m[1] === "change" ? "change" : Date.parse(m[1]!);
	if (until !== "change" && !Number.isFinite(until)) return null;
	return { until, atRevision: Number(m[2]) };
}
export function encodeSnooze(until: number | "change", revision: number): string {
	return `${until === "change" ? "change" : new Date(until).toISOString()}@r${revision}`;
}

// ---- registry ------------------------------------------------------------------------------------

/** "claude-code/claude-haiku-5-5/low"; the model may itself hold slashes. "off" is none. */
export function encodeModel(m: ModelChoice | null): string {
	return m ? [m.providerId, m.model, m.reasoningLevel ?? ""].join("/") : "off";
}
export function decodeModel(value: string | undefined): ModelChoice | null {
	if (!value || value === "off") return null;
	const parts = value.split("/");
	if (parts.length < 3) return null;
	const providerId = parts[0]!;
	const reasoningLevel = parts[parts.length - 1]! || null;
	const model = parts.slice(1, -1).join("/");
	return providerId && model ? { providerId, model, reasoningLevel } : null;
}

export function decodeProject(root: WireMessage): Project | null {
	const l = root.labels;
	if (!l[LABEL.project] || !l[LABEL.slug]) return null;
	return {
		projectId: l[LABEL.project]!,
		slug: l[LABEL.slug]!,
		name: prose(root.text) || l[LABEL.project]!,
		prefix: l[LABEL.prefix] ?? l[LABEL.slug]!.toUpperCase(),
		color: l[LABEL.color] ?? "#6b7280",
		orchestrator: l[LABEL.orch] || null,
		summarizer: l[LABEL.summarizer] || null,
		registryId: root.id,
	};
}
export function projectLabels(p: {
	projectId: string;
	slug: Slug;
	prefix: string;
	color: string;
}): Record<string, string> {
	return { [LABEL.project]: p.projectId, [LABEL.slug]: p.slug, [LABEL.prefix]: p.prefix, [LABEL.color]: p.color };
}

/** A new project's slug: its prefix, lowercased; never changes after. */
export function slugFor(prefix: string, taken: Set<string>): Slug {
	const base = prefix.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "p";
	if (base !== "main" && !taken.has(base)) return base;
	for (let n = 2; ; n++) if (!taken.has(`${base}${n}`)) return `${base}${n}`;
}

export function decodeConfig(
	root: WireMessage | null,
	newestOrders: WireMessage | null,
	principals: Principals,
): Config {
	const l = root?.labels ?? {};
	return {
		main: l[LABEL.main] || null,
		mainModel: decodeModel(l[LABEL.mainModel]),
		summaryModel: decodeModel(l[LABEL.summaryModel]),
		setupDone: l[LABEL.setup] === "done",
		orders: newestOrders ? decodeOrders(newestOrders, principals) : null,
	};
}
export function decodeOrders(m: WireMessage, principals: Principals): Orders {
	return { text: prose(m.text), by: actorOf(m.by, principals), at: createdAtOf(m), messageId: m.id };
}

export function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
export function oneLine(text: string, max: number): string {
	return clip(text.replace(/\s+/g, " ").trim(), max);
}
