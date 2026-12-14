// The domain the app and the server share (ADR 0001). The server derives these
// from OB views in server/board/vocab.ts; the app never sees an OB wire shape,
// a token or a label key. Every status is a pure function of OB state plus
// bb's live thread status, so nothing here is stored.

import type { TaskHistory } from "./queue";

// ---- ids ---------------------------------------------------------------------

/** OB message id of a work task's root ("5123"). The key LIN-7 is derived. */
export type TaskId = string;
/** OB message id of an inbox item's root ("5130"). */
export type ItemId = string;
/** bb thread id ("thr_abc123def4"). */
export type ThreadId = string;
/** bb project id. */
export type ProjectId = string;
/** Channel segment for a project ("lin"): the lowercased first prefix, never renamed. */
export type Slug = string;
/** OB message id of any message. */
export type MessageId = string;

// ---- OB task states, as OB names them ----------------------------------------

export const OB_STATES = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"] as const;
export type ObState = (typeof OB_STATES)[number];

/** OB's hold on a blocked task. Items carry one while waiting; kind = item kind. */
export type Hold = { kind: string; reason: string };

// ---- registry ----------------------------------------------------------------

export type ModelChoice = { providerId: string; model: string; reasoningLevel: string | null };

export type ProjectRef = { projectId: ProjectId; slug: Slug; name: string; prefix: string; color: string };

export type Project = ProjectRef & {
	/** The registered orchestrator: one label value, so there is at most one. */
	orchestrator: ThreadId | null;
	summarizer: ThreadId | null;
	/** OB message id of this project's root in bb/projects. */
	registryId: MessageId;
};

export type Orders = { text: string; by: Actor; at: number; messageId: MessageId };

export type Config = {
	/** Written only as the user: agents can't write bb/config. */
	main: ThreadId | null;
	mainModel: ModelChoice | null;
	/** null: summaries off. */
	summaryModel: ModelChoice | null;
	setupDone: boolean;
	/** Newest reply in bb/orders, verbatim. */
	orders: Orders | null;
};

export type Registry = { config: Config; projects: Project[] };

// ---- actors ------------------------------------------------------------------

/** Who wrote or owns something on OB, resolved to a bb role where one exists. */
export type Actor =
	| { is: "user"; name: string }
	| { is: "main" }
	| { is: "orchestrator"; slug: Slug }
	| { is: "bb"; profile: string | null }
	| { is: "other"; actorId: string; name: string };

// ---- items -------------------------------------------------------------------

export const ITEM_KINDS = ["decision", "approval", "action", "secret", "question", "review", "blocked", "failed"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export type StepValue = { label: string; value: string };

export type Step = {
	do: string;
	where: string;
	values: StepValue[];
	command: string | null;
	check: string;
};

export type Evidence = {
	label: string;
	detail: string | null;
	url: string | null;
	thread: ThreadId | null;
	path: string | null;
};

// ---- materials -----------------------------------------------------------------

/** How bb shows a material: Markdown renders, images show, the rest downloads. */
export type MaterialView = "markdown" | "image" | "html" | "csv" | "text" | "pdf" | "other";

/**
 * The machine that holds a file. `via`: an explicit host the filer named (a `host` label or a
 * `<machine>:/path` evidence path), the machine of a thread the item or task names, or main.
 * hostId is null when no bb machine has that name.
 */
export type MaterialMachine = { hostId: string | null; name: string; via: "explicit" | "thread" | "main" };

/** Where the user opens a material. */
export type MaterialOpen =
	| { is: "host"; path: string; machine: MaterialMachine }
	| { is: "url"; url: string }
	/** An OB attachment; the plugin's own route streams it with the plugin's token. */
	| { is: "attachment"; attachmentId: string; on: MessageId; type: string; size: number };

/** A file or link the task or item points at, so the user can open it from any device. */
export type Material = {
	/** Stable within one list. */
	key: string;
	/** The file's name, or the evidence label for a link. */
	name: string;
	/** The evidence label, when it says more than the name. */
	label: string | null;
	/** Where the task or item mentions it: "Evidence", "Description", "Reply by the BRA orchestrator". */
	from: string;
	open: MaterialOpen;
	view: MaterialView;
};

export type SecretAsk = {
	names: string[];
	writeEnv: string | null;
	purpose: string | null;
	thread: ThreadId | null;
};

/**
 * An open Inbox input, as `inbox.openSecretInput` answers it to the card that opened it. The
 * nonce is the only key to it: it lives in that card's component state, never in OB, a URL,
 * storage or a signal. Names, the path and the machine come from the item.
 */
export type SecretInputSession = {
	nonce: string;
	/** On the server's clock. */
	expiresAt: number;
	/** Time left when the server answered: the card counts down from its own clock. */
	expiresInMs: number;
	names: string[];
	/** The env file, absolute, on `machine`. */
	path: string;
	machine: string | null;
	/** The item's `secret.overwrite` label is `yes`: Save may replace names the file sets already. */
	overwrite: boolean;
	/** Names the file set when the input opened, which Save replaces. Empty without overwrite. */
	replaces: string[];
};

/**
 * Where filling in a secret item stands: bb Tasks' input in the Inbox card (via "inbox"), or bb's
 * form in the requesting thread (via "thread"). Metadata only: names, a path, a machine, times and
 * a status. Values never reach OB or this shape.
 *
 * asking: the plugin asked the requesting thread to open the form; no form yet.
 * waiting: the input or the form is open until `expiresAt`.
 * submitted: the user submitted it; bb Tasks waits for word that bb wrote the file.
 * written: bb wrote the file on the thread's machine.
 * cancelled, expired: the form closed without values.
 * failed: the user submitted it, and the thread reported that bb didn't write the file.
 * unconfirmed: the user submitted it, and no word came on whether bb wrote the file.
 * After cancelled, expired, failed or unconfirmed the item stays open, and Fill in secrets asks again.
 */
export const SECRET_FORM_STATES = [
	"asking",
	"waiting",
	"submitted",
	"written",
	"cancelled",
	"expired",
	"failed",
	"unconfirmed",
] as const;
export type SecretFormState = (typeof SECRET_FORM_STATES)[number];

export type SecretForm = {
	state: SecretFormState;
	/** "inbox": bb Tasks' masked input in the Inbox card. "thread": bb's form in the requesting thread. */
	via: "thread" | "inbox";
	/** The requesting thread: where the file is written. */
	thread: ThreadId;
	/** Its title, from bb (not stored). */
	threadTitle: string | null;
	/** bb's interaction id ("thread"), or the input's public id ("inbox", not its nonce); null while asking. */
	request: string | null;
	/**
	 * The form came from the line bb Tasks sent, which reports how the write went on its own.
	 * Any other form (the thread's own, or one reused) needs the thread asked to report.
	 */
	chained: boolean;
	/** When it entered this state. */
	at: number;
	expiresAt: number | null;
	/** Why it closed, in plain words. */
	reason: string | null;
	/** The dotenv file, absolute, once bb names it. */
	path: string | null;
	machine: string | null;
	names: string[];
};

/** The bb.ask@1 block, read. */
export type Ask = {
	kind: ItemKind;
	/** One plain line under 120 characters. */
	ask: string;
	/** At most 4 sentences, 480 characters. */
	why: string;
	options: { label: string; detail: string | null }[];
	/** Clamped at read: an out-of-range pick reads as null. */
	pick: number | null;
	steps: Step[];
	/** The filer's needsOutput, or a step whose check asks for pasted output. */
	needsOutput: boolean;
	agentCanRun: boolean;
	evidence: Evidence[];
	secret: SecretAsk | null;
	/** Markdown after the block. */
	details: string | null;
	/** Imported under bb.legacy-ask@1. */
	legacy: boolean;
};

/** What bb attached to an item it filed itself (honored only on items written as ob:bot:bb-tasks). */
export type BbOrigin =
	| { is: "native"; thread: ThreadId; interaction: string; form: "approval" | "question" }
	| { is: "failure"; thread: ThreadId; request: string | null; seq: number | null };

/** bb.answer@1 actions. dismiss calls off an item, cancel a work task; the rest answer. */
export const ANSWER_ACTIONS = [
	"pick",
	"text",
	"approve",
	"deny",
	"done",
	"looks_good",
	"retry",
	"agent",
	"secret_added",
	"dismiss",
	"cancel",
] as const;
export type AnswerAction = (typeof ANSWER_ACTIONS)[number];
export type AnswerOnlyAction = Exclude<AnswerAction, "dismiss" | "cancel">;

/** Answers that say the user did the steps. On an item that needs output, each needs it pasted. */
export const OUTPUT_ACTIONS = ["done", "looks_good", "approve"] as const;
export type OutputAction = (typeof OUTPUT_ACTIONS)[number];
export const takesOutput = (action: string): action is OutputAction =>
	(OUTPUT_ACTIONS as readonly string[]).includes(action);

export type Answer = {
	action: AnswerAction;
	option: number | null;
	tookPick: boolean;
	/** The reply's words. */
	text: string;
	by: Actor;
	at: number;
	messageId: MessageId;
};

export type DeliveryStatus = "sending" | "started" | "queued" | "steered" | "dispatched" | "cancelled" | "failed" | "skipped";

/** Receipt labels on the user's reply, written by the notifier. */
export type Delivery = { status: DeliveryStatus; thread: ThreadId | null; at: number; error: string | null };

/** blocked -> waiting; ready or claimed -> with the agent; completed -> resolved; canceled -> dismissed. */
export type ItemStatus =
	| { is: "waiting" }
	| { is: "with_agent"; answer: Answer | null; delivery: Delivery | null; claimedUntil: number | null }
	| { is: "resolved"; answer: Answer | null; result: string | null; at: number }
	| { is: "dismissed"; reason: string; at: number };

export type Band = "due" | "stopped" | "goes_on";

/** Root label `snooze=<until ISO | change>@r<revision>`. Stops applying on its own. */
export type Snooze = { until: number | "change"; atRevision: number };

export type Item = {
	id: ItemId;
	/** Board number of the item root, shown as "#5130". */
	number: number | null;
	project: ProjectRef | null;
	task: { id: TaskId; key: string; title: string } | null;
	ask: Ask;
	bb: BbOrigin | null;
	/** Secret items: bb's secret form, once Fill in secrets ran or the thread opened one. */
	secretForm: SecretForm | null;
	/**
	 * Secret items: the filer's `secret.overwrite` label is exactly `yes`, so the Inbox input may
	 * replace names the env file sets already. Any other value, or none, means it refuses to.
	 */
	secretOverwrite: boolean;
	/** Who acts on the answer. */
	owner: Actor;
	source: ThreadId | null;
	/** Thread the notifier delivers to: `wake` label, else the owner's registered thread. */
	target: ThreadId | null;
	dueAt: number | null;
	status: ItemStatus;
	/** Some open work task needs this item, or it is a failure. Drives the "stopped" band. */
	stopsWork: boolean;
	band: Band;
	snooze: Snooze | null;
	snoozedNow: boolean;
	revision: number;
	createdAt: number;
	updatedAt: number;
	/** Files and links the item points at, from its evidence, its text, its replies and their attachments. */
	materials: Material[];
};

/** A work task held without an item (review, stuck, or an agent's block_task). */
export type BareHold = { task: TaskSummary; hold: Hold; createdAt: number };

/** One Inbox row. */
export type InboxEntry = { is: "item"; item: Item } | { is: "hold"; hold: BareHold };

// ---- work tasks ---------------------------------------------------------------

export type Glyph = "working" | "idle" | "needs" | "stuck" | "failed" | "done" | "off";

export type LinkedThread = { thread: ThreadId; as: "worker" | "owner"; title: string; glyph: Glyph };

export type Need =
	| { is: "item"; id: ItemId; ask: string; status: ItemStatus["is"] }
	| { is: "task"; id: TaskId; key: string; title: string; state: ObState };

/** OB state first; bb's live thread status refines "ready". A claim never means working. */
export type TaskStatus =
	| { is: "waiting_on_you"; items: ItemId[] }
	| { is: "waiting_on_agent"; items: ItemId[] }
	| { is: "waiting_on_task"; tasks: TaskId[] }
	| { is: "waiting_on_dismissed"; items: ItemId[] }
	| { is: "working" }
	| { is: "idle" }
	| { is: "queued" }
	| { is: "held"; hold: Hold }
	| { is: "done"; result: string | null }
	| { is: "failed"; reason: string }
	| { is: "cancelled"; reason: string };

export type TaskStatusName = TaskStatus["is"];

export type TaskSummary = {
	id: TaskId;
	key: string;
	number: number;
	project: ProjectRef;
	title: string;
	state: ObState;
	status: TaskStatus;
	owner: Actor;
	threads: LinkedThread[];
	needs: Need[];
	openItems: number;
	last: { text: string; by: Actor; at: number; outcome: string | null } | null;
	activityAt: number;
	createdAt: number;
	doneAt: number | null;
};

export type Outcome = { messageId: MessageId; kind: string; text: string; thread: ThreadId | null; by: Actor; at: number };

export type Reaction = { emoji: string; count: number; mine: boolean };
/** The reactions the picker offers, as characters. OB stores each under its short name (thumbs_up). */
export const REACTIONS = ["👍", "✅", "👀", "❤️", "🎉", "🚀", "❓", "👎"] as const;

export type TimelineEntry =
	| {
			is: "reply";
			messageId: MessageId;
			by: Actor;
			at: number;
			text: string;
			labels: Record<string, string>;
			reactions: Reaction[];
			outcome: string | null;
			answer: Answer | null;
			delivery: Delivery | null;
	  }
	| { is: "event"; cursor: string; by: Actor | null; at: number; type: string; text: string };

export type TaskDetail = {
	task: TaskSummary;
	description: string;
	prompt: { text: string; thread: ThreadId | null } | null;
	summary: { text: string; at: number } | null;
	/** Replies and the task's own events, oldest first, merged by cursor. */
	timeline: TimelineEntry[];
	outcomes: Outcome[];
	/** Queue stops, child start, PR, merge, deploy and the final report, from the outcomes and links. */
	history?: TaskHistory;
	items: Item[];
	/** Files and links the task's description, replies and attachments point at. Its items carry their own. */
	materials: Material[];
};

// ---- thread tree and side panel ----------------------------------------------

export type ThreadRole = "main" | "orchestrator" | "worker" | "owner" | "summarizer" | "other";

export type TreeNode = {
	thread: ThreadId;
	parent: ThreadId | null;
	role: ThreadRole;
	title: string;
	glyph: Glyph;
	/** Key of the linked task, if any. */
	task: string | null;
};

export type RowBadge = { key: string; color: string; waiting: number; glyph: Glyph } | null;

// ---- generic Board page --------------------------------------------------------

export type BoardChannel = { name: string; threads: number; lastAt: number | null };

/** Any message on the board. Items and tasks link to their own pages. */
export type BoardRow = {
	id: MessageId;
	channel: string;
	by: Actor;
	text: string;
	labels: Record<string, string>;
	reactions: Reaction[];
	replies: number;
	at: number;
	editedAt: number | null;
	task: { state: ObState; hold: Hold | null } | null;
	opens: { item: ItemId } | { task: TaskId } | null;
};

// ---- counts and live state ------------------------------------------------------

export type Tone = "neutral" | "warning" | "critical";

export type Counts = { waiting: number; snoozed: number; open: number; working: number; badge: Tone };

/** The server's link to OB's event feed. */
export type Live = "live" | "catching_up" | "retrying" | "offline" | "unconfigured";

// ---- derivations (pure; the server child fills the bodies) --------------------

export function taskKey(prefix: string, number: number): string {
	return `${prefix}-${number}`;
}

/** completed, failed, canceled, blocked map straight; waiting reads its needs; ready and claimed read the threads. */
export function taskStatus(
	state: ObState,
	hold: Hold | null,
	needs: Need[],
	threads: LinkedThread[],
	ended: { result: string | null; reason: string | null },
): TaskStatus {
	switch (state) {
		case "completed":
			return { is: "done", result: ended.result };
		case "failed":
			return { is: "failed", reason: ended.reason ?? "" };
		case "canceled":
			return { is: "cancelled", reason: ended.reason ?? "" };
		case "blocked":
			return { is: "held", hold: hold ?? { kind: "blocked", reason: ended.reason ?? "" } };
		case "waiting": {
			const items = (status: ItemStatus["is"]) =>
				needs.flatMap((n) => (n.is === "item" && n.status === status ? [n.id] : []));
			const waiting = items("waiting");
			if (waiting.length) return { is: "waiting_on_you", items: waiting };
			const withAgent = items("with_agent");
			if (withAgent.length) return { is: "waiting_on_agent", items: withAgent };
			const dismissed = items("dismissed");
			if (dismissed.length) return { is: "waiting_on_dismissed", items: dismissed };
			return {
				is: "waiting_on_task",
				tasks: needs.flatMap((n) => (n.is === "task" && n.state !== "completed" ? [n.id] : [])),
			};
		}
		default:
			if (threads.some((t) => t.glyph === "working")) return { is: "working" };
			if (threads.length) return { is: "idle" };
			return { is: "queued" };
	}
}

export function itemStatus(
	state: ObState,
	answer: Answer | null,
	delivery: Delivery | null,
	ended: { result: string | null; reason: string | null; at: number },
	claimedUntil: number | null,
): ItemStatus {
	switch (state) {
		case "blocked":
			return { is: "waiting" };
		case "completed":
			return { is: "resolved", answer, result: ended.result, at: ended.at };
		case "canceled":
			return { is: "dismissed", reason: ended.reason ?? "", at: ended.at };
		default:
			// ready, claimed; waiting and failed never happen to items and read as with the agent.
			return { is: "with_agent", answer, delivery, claimedUntil: state === "claimed" ? claimedUntil : null };
	}
}

/** Due within 24 h by deadline, then work stopped, then work goes on. */
export function band(dueAt: number | null, stopsWork: boolean, now: number): Band {
	if (dueAt !== null && dueAt - now <= 24 * 3600_000) return "due";
	return stopsWork ? "stopped" : "goes_on";
}

/** Applies while its time hasn't come, the root hasn't changed, and no deadline is within 2 h. */
export function snoozedNow(snooze: Snooze | null, revision: number, dueAt: number | null, now: number): boolean {
	if (!snooze) return false;
	if (snooze.atRevision !== revision) return false;
	if (dueAt !== null && dueAt - now <= 2 * 3600_000) return false;
	return snooze.until === "change" || snooze.until > now;
}

/** Waiting, unsnoozed items. Critical: a deadline under 2 h, or work stopped over 1 h. Warning: any due band. */
export function badge(items: Item[], now: number): { count: number; tone: Tone } {
	let count = 0;
	let tone: Tone = "neutral";
	for (const item of items) {
		if (item.status.is !== "waiting" || snoozedNow(item.snooze, item.revision, item.dueAt, now)) continue;
		count++;
		const dueSoon = item.dueAt !== null && item.dueAt - now < 2 * 3600_000;
		const stoppedLong = item.stopsWork && now - item.createdAt > 3600_000;
		if (dueSoon || stoppedLong) tone = "critical";
		else if (tone === "neutral" && band(item.dueAt, item.stopsWork, now) === "due") tone = "warning";
	}
	return { count, tone };
}

/** Same PASTE regex as the old shared/steps.ts outputNeeded. */
export function needsOutput(filerSaid: boolean, steps: Pick<Step, "check">[]): boolean {
	const PASTE = /\b(paste|pasted|pasting)\b|\bcopy (the|its|this) output\b/i;
	return filerSaid || steps.some((s) => PASTE.test(s.check));
}
