// bb's dispatch queue as bb Tasks shows it (PER-5). bb holds a message as a queued row when the
// target thread is busy or the host is at its concurrency limit. The row carries why in
// `waitingOn`; this file names the reasons the user cares about and derives a task's history
// from its outcomes. Pure: the server and the app both import it.

import type { Outcome, ThreadId } from "./model";

/** Why bb holds a message. host_full and busy_turn are the two the slowdown audit measured. */
export type QueueReason =
	| { is: "host_full"; running: number; limit: number; host: string }
	| { is: "busy_turn" }
	| { is: "other"; text: string };

/** One message bb has queued and not yet dispatched. */
export type QueueWait = {
	/** bb's queued message id. */
	id: string;
	/** The thread the message waits to reach. */
	thread: ThreadId;
	/** The thread that sent it, when one did. */
	from: ThreadId | null;
	reason: QueueReason;
	/** When bb queued it. */
	queuedAt: number;
	/** Thread titles as bb has them, filled by the server for the UI. */
	threadTitle?: string | null;
	fromTitle?: string | null;
};

/** One wait that ended in a dispatch, as recorded on the task (outcome kind `queue`). */
export type QueueStop = {
	thread: ThreadId | null;
	from: ThreadId | null;
	reason: QueueReason["is"];
	text: string;
	queuedAt: number | null;
	acceptedAt: number | null;
	at: number;
};

/** The canonical task's history, picked from its outcomes and links. */
export type TaskHistory = {
	queue: QueueStop[];
	childStart: { at: number; thread: ThreadId | null; text: string | null } | null;
	pr: { at: number; text: string; url: string | null } | null;
	merge: { at: number; text: string; sha: string | null } | null;
	deploy: { at: number; text: string } | null;
	report: { at: number; text: string } | null;
};

/** The outcome kind the plugin writes when a queued message reaches its thread. */
export const QUEUE_OUTCOME = "queue";

/** Labels on a `queue` outcome reply, besides `outcome` and `thread`. */
export const QUEUE_LABEL = {
	from: "queue.from",
	reason: "queue.reason",
	at: "queue.at",
	accepted: "queue.accepted",
} as const;

/** The plugin id of bb's built-in limiter, and the reason text its dispatch hook returns. */
export const LIMITER_PLUGIN = "concurrency-limit";
const LIMIT_TEXT = /^(?:concurrency-limit:\s*)?(\d+) of (\d+) running on (?:host (.+?)|(all hosts))(?:[;,.\n]|$)/;

/** bb's row wait, as the SDK types it (ThreadQueuedMessage.waitingOn). */
export type RowWait =
	| { kind: "plugin"; pluginId: string; reason: string }
	| { kind: "host-offline"; hostName: string }
	| { kind: string; [key: string]: unknown }
	| null;

/** The row state as bb names it. Only `claimed` means bb is dispatching it now. */
export type RowState = "queued" | "waiting" | "scheduled" | "claimed" | "failed_retrying" | "failed_exhausted";

const CORE_WAITS: Record<string, string> = {
	time: "scheduled for later",
	stopping: "the thread is stopping",
	"turn-starting": "a turn is starting",
	provisioning: "the workspace is being set up",
	interaction: "waiting on an approval or answer in the thread",
	"app-update": "waiting for a bb update",
	superseded: "replaced by a newer message",
};

/** Names a row's wait. A concurrency-limit wait reads as host_full with its numbers. */
export function queueReason(
	wait: RowWait,
	state: RowState | string = "queued",
	failure: string | null = null,
): QueueReason {
	if (state === "failed_retrying" || state === "failed_exhausted")
		return { is: "other", text: failure ? `delivery failed: ${failure}` : "delivery failed" };
	if (!wait) return { is: "other", text: "queued" };
	if (wait.kind === "thread-busy") return { is: "busy_turn" };
	if (wait.kind === "plugin") {
		const reason = typeof wait.reason === "string" ? wait.reason : "";
		const m = LIMIT_TEXT.exec(reason.trim());
		if (m && (wait.pluginId === LIMITER_PLUGIN || reason.startsWith(`${LIMITER_PLUGIN}:`)))
			return { is: "host_full", running: Number(m[1]), limit: Number(m[2]), host: m[3] ?? m[4]! };
		const plugin = typeof wait.pluginId === "string" ? wait.pluginId : "a plugin";
		return { is: "other", text: reason ? `${plugin}: ${reason}` : `held by ${plugin}` };
	}
	if (wait.kind === "host-offline")
		return {
			is: "other",
			text: typeof wait.hostName === "string" ? `host ${wait.hostName} is offline` : "the host is offline",
		};
	return { is: "other", text: CORE_WAITS[wait.kind] ?? wait.kind };
}

/** "host main full, 15 of 15 running" / "busy turn" / the other reason's words. */
export function reasonText(r: QueueReason): string {
	if (r.is === "host_full")
		return `${r.host === "all hosts" ? "all hosts" : `host ${r.host}`} full, ${r.running} of ${r.limit} running`;
	if (r.is === "busy_turn") return "busy turn";
	return r.text;
}

/** Short label for a chip. */
export function reasonLabel(r: QueueReason): string {
	if (r.is === "host_full") return `Host full ${r.running}/${r.limit}`;
	if (r.is === "busy_turn") return "Busy turn";
	return "Queued";
}

/** "8s", "5m 34s", "1h 02m". */
export function duration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

/** The text of a `queue` outcome. */
export function queueStopText(input: {
	reasons: QueueReason[];
	queuedAt: number;
	acceptedAt: number;
	thread: ThreadId;
	from: ThreadId | null;
}): string {
	const seen = new Set<string>();
	const reasons = input.reasons.map(reasonText).filter((t) => !seen.has(t) && seen.add(t));
	const who = input.from ? `Message from ${input.from} to ${input.thread}` : `Message to ${input.thread}`;
	return `${who} waited ${duration(input.acceptedAt - input.queuedAt)} in bb's queue (${reasons.join(", then ")}). Queued ${new Date(input.queuedAt).toISOString()}, accepted ${new Date(input.acceptedAt).toISOString()}.`;
}

const ms = (iso: string | undefined): number | null => {
	if (!iso) return null;
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : null;
};
const URL_RE = /https?:\/\/\S+?(?=[)\]>,.;]?(?:\s|$))/;
const PR_URL = /https?:\/\/\S*\/pull\/\d+/;
const SHA = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;

/**
 * The history the task page shows: queue stops, child start, PR, merge, deploy and the final
 * report. Outcomes come newest first (TaskDetail.outcomes); `labels` holds each outcome reply's
 * raw labels by message id, for the queue stops. Child start is the earliest `start` outcome,
 * else the earliest worker thread's start.
 */
export function taskHistory(
	outcomes: Outcome[],
	labels: (messageId: string) => Record<string, string>,
	workers: { thread: ThreadId; startedAt: number | null }[],
): TaskHistory {
	const oldest = [...outcomes].sort((a, b) => a.at - b.at);
	const first = (kind: string) => oldest.find((o) => o.kind === kind) ?? null;
	const last = (kind: string) => [...oldest].reverse().find((o) => o.kind === kind) ?? null;
	const queue: QueueStop[] = oldest
		.filter((o) => o.kind === QUEUE_OUTCOME)
		.map((o) => {
			const l = labels(o.messageId);
			const reason = l[QUEUE_LABEL.reason];
			return {
				thread: o.thread,
				from: l[QUEUE_LABEL.from] ?? null,
				reason: reason === "host_full" || reason === "busy_turn" ? reason : "other",
				text: o.text,
				queuedAt: ms(l[QUEUE_LABEL.at]),
				acceptedAt: ms(l[QUEUE_LABEL.accepted]) ?? o.at,
				at: o.at,
			};
		});
	const start = first("start");
	const earliest = workers
		.filter((w): w is { thread: ThreadId; startedAt: number } => w.startedAt !== null)
		.sort((a, b) => a.startedAt - b.startedAt)[0];
	const childStart =
		start && (!earliest || start.at <= earliest.startedAt)
			? { at: start.at, thread: start.thread, text: start.text }
			: earliest
				? { at: earliest.startedAt, thread: earliest.thread, text: null }
				: null;
	const pr = last("pr");
	const merge = last("merge");
	const deploy = last("deploy");
	const report = last("done");
	return {
		queue,
		childStart,
		pr: pr ? { at: pr.at, text: pr.text, url: PR_URL.exec(pr.text)?.[0] ?? URL_RE.exec(pr.text)?.[0] ?? null } : null,
		merge: merge ? { at: merge.at, text: merge.text, sha: SHA.exec(merge.text)?.[0] ?? null } : null,
		deploy: deploy ? { at: deploy.at, text: deploy.text } : null,
		report: report ? { at: report.at, text: report.text } : null,
	};
}
