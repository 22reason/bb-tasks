// Words and times the app shows. Pure, so the tests and the screens agree.
import type {
	Actor,
	AnswerAction,
	Delivery,
	Glyph,
	ItemKind,
	ItemStatus,
	Live,
	ObState,
	TaskStatus,
	TaskStatusName,
} from "../shared/model";

export const errorText = (cause: unknown) =>
	cause instanceof Error ? cause.message : String(cause);

export const time = (at: number) =>
	new Intl.DateTimeFormat(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).format(at);

export const dateTime = (at: number) =>
	new Intl.DateTimeFormat(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	}).format(at);

export function age(at: number, now = Date.now()): string {
	const minutes = Math.max(0, Math.floor((now - at) / 60_000));
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 1440)
		return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
	return `${Math.floor(minutes / 1440)}d`;
}

export function deadline(at: number, now = Date.now()): string {
	if (Math.abs(at - now) < 60_000) return at > now ? "in <1m" : "overdue";
	if (at <= now) return `overdue ${age(at, now)}`;
	return `in ${age(now, at)}`;
}

export const KIND_LABELS: Record<ItemKind, string> = {
	decision: "Decision",
	approval: "Approval",
	action: "Action",
	secret: "Secret",
	question: "Question",
	review: "Review",
	blocked: "Blocked",
	failed: "Failed",
};

export const STATUS_LABELS: Record<TaskStatusName, string> = {
	waiting_on_you: "Waiting on you",
	waiting_on_agent: "With the agent",
	waiting_on_task: "Waiting on a task",
	waiting_on_dismissed: "Needs a new plan",
	working: "Working",
	idle: "Idle",
	queued: "Queued",
	held: "Held",
	done: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

export function statusLabel(status: TaskStatus): string {
	if (status.is === "held") return `Held: ${status.hold.kind}`;
	return STATUS_LABELS[status.is];
}

/** The drawing a status uses. "queued" and "held" are drawn by Glyph too. */
export type GlyphKind = Glyph | "queued" | "held" | "cancelled" | "ok";

export function statusGlyph(status: TaskStatusName): GlyphKind {
	switch (status) {
		case "waiting_on_you":
			return "needs";
		case "held":
			return "held";
		case "waiting_on_agent":
		case "waiting_on_task":
		case "queued":
			return "queued";
		case "waiting_on_dismissed":
			return "stuck";
		case "working":
			return "working";
		case "idle":
			return "idle";
		case "done":
			return "done";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
	}
}

export const GLYPH_LABELS: Record<Glyph, string> = {
	working: "Working",
	idle: "Idle",
	needs: "Needs you",
	stuck: "Stuck",
	failed: "Failed",
	done: "Done",
	off: "Off",
};

export const OB_STATE_LABELS: Record<ObState, string> = {
	waiting: "waiting",
	ready: "ready",
	claimed: "claimed",
	blocked: "blocked",
	completed: "completed",
	failed: "failed",
	canceled: "canceled",
};

/** Board columns: OB's own states read the way the user acts on them. */
export const BOARD_COLUMNS: {
	id: string;
	title: string;
	statuses: TaskStatusName[];
}[] = [
	{ id: "you", title: "Needs you", statuses: ["waiting_on_you", "held"] },
	{
		id: "waiting",
		title: "Waiting",
		statuses: ["waiting_on_agent", "waiting_on_task", "waiting_on_dismissed"],
	},
	{ id: "working", title: "Working", statuses: ["working"] },
	{ id: "idle", title: "Not running", statuses: ["idle", "queued"] },
	{ id: "done", title: "Done", statuses: ["done"] },
	{ id: "failed", title: "Failed", statuses: ["failed"] },
	{ id: "cancelled", title: "Cancelled", statuses: ["cancelled"] },
];

export function actorName(actor: Actor | null): string {
	if (!actor) return "OB";
	switch (actor.is) {
		case "user":
			return "You";
		case "main":
			return "Main";
		case "orchestrator":
			return `${actor.slug.toUpperCase()} orchestrator`;
		case "bb":
			return actor.profile === "summary" ? "Summarizer" : "bb Tasks";
		case "other":
			return actor.name;
	}
}

export const ACTION_LABELS: Record<AnswerAction, string> = {
	pick: "Picked",
	text: "Replied",
	approve: "Approved",
	deny: "Denied",
	done: "Done",
	looks_good: "Looks good",
	retry: "Retry",
	agent: "Asked an agent to do it",
	secret_added: "Added the secret",
	dismiss: "Dismissed",
	cancel: "Cancelled",
};

export function deliveryText(delivery: Delivery | null): string {
	if (!delivery) return "Waiting for the notifier";
	const to = delivery.thread ? ` to ${delivery.thread}` : "";
	switch (delivery.status) {
		case "sending":
			return `Sending${to}`;
		case "started":
			return `Started a turn${to}`;
		case "queued":
			return `Queued${to}`;
		case "steered":
			return `Steered the running turn${to}`;
		case "dispatched":
			return `Delivered${to}`;
		case "cancelled":
			return "Delivery cancelled";
		case "skipped":
			return "Not sent: nothing needed telling";
		case "failed":
			return `Couldn't deliver${to}: ${delivery.error ?? "unknown error"}`;
	}
}

export function itemStatusText(status: ItemStatus): string {
	switch (status.is) {
		case "waiting":
			return "Waiting on you";
		case "with_agent":
			return "With the agent";
		case "resolved":
			return status.result ? `Resolved: ${status.result}` : "Resolved";
		case "dismissed":
			return status.reason ? `Dismissed: ${status.reason}` : "Dismissed";
	}
}

export const LIVE_TEXT: Record<Exclude<Live, "live">, string> = {
	catching_up: "Catching up with the board. Lists may be a few seconds behind.",
	retrying:
		"The board isn't answering. Retrying; your answers wait and go out when it's back.",
	offline: "The board is offline. Lists show the last state the plugin saw.",
	unconfigured: "The board isn't set up yet. Open Setup to connect it.",
};

/** Next 9:00 local time after `now`. */
export function tomorrowAtNine(now = Date.now()): number {
	const next = new Date(now);
	next.setDate(next.getDate() + 1);
	next.setHours(9, 0, 0, 0);
	return next.getTime();
}

export function clientId(): string {
	const random =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replaceAll("-", "")
			: Math.random().toString(36).slice(2) +
				Math.random().toString(36).slice(2);
	return `ui${random}`.slice(0, 40);
}

/** Unsent answers' client ids, by what was answered and how. */
const unsent = new Map<string, string>();

/**
 * The client id for one answer: the same answer sent again (after a failed send, say bb's RPC
 * timing out while the server still retried) gets the same id, so OB keeps the first write.
 * `sent` forgets it: a later answer to a new question gets a new id.
 */
export function answerId(target: string, answer: unknown): {
	id: string;
	sent(): void;
} {
	const key = `${target}\n${JSON.stringify(answer)}`;
	let id = unsent.get(key);
	if (!id) {
		id = clientId();
		unsent.set(key, id);
		if (unsent.size > 200) unsent.delete(unsent.keys().next().value!);
	}
	return { id, sent: () => void unsent.delete(key) };
}

/**
 * Label keys OB and bb Tasks write for their own bookkeeping: task numbers,
 * thread links, delivery receipts, the import's trail, and the registry and
 * config roots in bb/projects and bb/config. People never set them, so the
 * screens keep them under Details. Keys the user may set (due, wake, snooze)
 * and their own labels stay in sight. Mirrors LABEL in server/board/vocab.ts.
 */
const INTERNAL_LABEL =
	/^(?:(?:board|thread|mig|bb|native|failure|secret|delivery|main|summary)\.|(?:delivery|outcome|thread|summary|prompt|task|source|setup|main|project|slug|prefix|color|orch|summarizer)$)/;

export const isInternalLabel = (key: string) => INTERNAL_LABEL.test(key);

/** Splits labels into the ones a person reads and the plumbing. */
export function splitLabels(
	labels: Record<string, string>,
	hide: readonly string[] = [],
): { shown: [string, string][]; internal: [string, string][] } {
	const shown: [string, string][] = [];
	const internal: [string, string][] = [];
	for (const entry of Object.entries(labels)) {
		if (hide.includes(entry[0])) continue;
		(isInternalLabel(entry[0]) ? internal : shown).push(entry);
	}
	return { shown, internal };
}

const UNSAFE = "[^\\s<>\"'`]";
/**
 * A URL, or an absolute or home path. A path runs on across a single space when
 * the next word holds a slash or ends in a file extension, so
 * "/Branding/Case studies/Northwind.md" stays one path. Emphasis marks
 * (`*`, `_`) may sit right before one.
 */
export const URL_OR_PATH = new RegExp(
	`https?://${UNSAFE}+|(?<![A-Za-z0-9/~]|\\]\\()(?:~/|/)${UNSAFE}+(?: (?=${UNSAFE}*/)${UNSAFE}+| [^\\s<>"'\`/.]+\\.[A-Za-z0-9]{1,8}(?![^\\s.,;:!?)\\]*_]))*`,
	"giu",
);

/** Trailing punctuation and emphasis marks belong to the sentence, not the link or path. */
export const trimTrailing = (match: string) =>
	match.replace(/[.,;:!?)\]*_]+$/, "");

/** Markdown that already means something: code, links, images, autolinks, HTML. */
const MARKDOWN_KEEP = new RegExp(
	`(${[
		"```[\\s\\S]*?(?:```|(?![\\s\\S]))",
		"~~~[\\s\\S]*?(?:~~~|(?![\\s\\S]))",
		"`[^`\\n]*`",
		// Indented code and link definitions, each a whole line.
		"(?<=^|\\n)(?: {4}|\\t)[^\\n]*",
		"(?<=^|\\n)[ \\t]{0,3}\\[[^\\]\\n]+\\]:[^\\n]*",
		"!?\\[[^\\]\\n]*\\]\\([^)\\n]*\\)",
		"!?\\[[^\\]\\n]*\\]\\[[^\\]\\n]*\\]",
		"<[A-Za-z][\\w+.-]*:[^>\\s]*>",
		"</?[A-Za-z!][^>\\n]*>",
	].join("|")})`,
	"g",
);

/**
 * Marks bare paths in Markdown as inline code so they read as paths and wrap
 * instead of running as prose. Code, links (text and target), images,
 * autolinks, HTML and URLs stay as written.
 */
export function pathsAsCode(markdown: string): string {
	return markdown
		.split(MARKDOWN_KEEP)
		.map((part, index) =>
			index % 2
				? part
				: part.replace(URL_OR_PATH, (match) => {
						if (/^https?:/i.test(match)) return match;
						const path = trimTrailing(match);
						return `\`${path}\`${match.slice(path.length)}`;
					}),
		)
		.join("");
}
