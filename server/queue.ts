// bb's dispatch queue, kept in memory from bb's events (PER-5). bb is the source: on start and
// every minute while anything waits, the tracker reloads bb's queue, so a missed event heals.
//
//   bb event              here
//   message.queued        the row is waiting: its reason and when it was queued, shown until it goes
//   message.dispatched    the row is gone; a host-full or busy-turn wait becomes a `queue` outcome
//                         on the task the message belongs to
//   message.cancelled     the row is gone, nothing recorded
//
// Nothing here changes bb's queue or its order. That needs core (see the PER-5 core proposal).

import type { ThreadId } from "../shared/model";
import { type QueueReason, type QueueWait, queueReason, type RowState, type RowWait } from "../shared/queue";

/** The fields of bb's ThreadQueuedMessage this reads. */
export type QueueRow = {
	id: string;
	threadId: string;
	senderThreadId: string | null;
	state: RowState | string;
	waitingOn: RowWait;
	failureReason?: string | null;
	createdAt: number;
	/** When a scheduled row comes due. Before then it isn't waiting on anything. */
	sendAt?: number | null;
};

/** A wait that ended in a dispatch, for the task's history. */
export type Dispatched = {
	id: string;
	thread: ThreadId;
	from: ThreadId | null;
	reasons: QueueReason[];
	queuedAt: number;
	acceptedAt: number;
};

/**
 * The work task a wait belongs to: the target's when it is a task's worker or owner (an
 * instruction to a child), else the sender's (a child's report to its orchestrator). Main and
 * orchestrators own many tasks, so a message between them names none.
 */
export function taskForWait(
	d: Pick<Dispatched, "thread" | "from">,
	taskOf: (thread: ThreadId) => string | null,
): string | null {
	return taskOf(d.thread) ?? (d.from ? taskOf(d.from) : null);
}

/** Waits shorter than this leave no outcome: the queue is doing its job. */
export const RECORD_MIN_MS = 10_000;
/** How often the tracker reloads bb's queue while anything waits. */
export const RELOAD_MS = 60_000;

type Tracked = { wait: QueueWait; reasons: QueueReason[] };

/** Scheduled for later and not due yet: bb holds it on purpose, nothing is in its way. */
export function notDue(row: Pick<QueueRow, "state" | "waitingOn" | "sendAt">, now: number): boolean {
	if (row.sendAt != null && row.sendAt > now) return true;
	return row.state === "scheduled" || row.waitingOn?.kind === "time";
}

export class QueueTracker {
	private readonly rows = new Map<string, Tracked>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;
	/** While load() waits on bb: what events said meanwhile, newer than the list it gets back. */
	private during: Map<string, "queued" | "gone"> | null = null;

	constructor(
		private readonly deps: {
			list: () => Promise<QueueRow[]>;
			now: () => number;
			/** A wait ended in a dispatch. Errors are the caller's to log. */
			record: (d: Dispatched) => Promise<void>;
			/** Threads whose waits changed. */
			changed: (threads: ThreadId[]) => void;
			log: (message: string, error?: unknown) => void;
		},
	) {}

	/** bb's queue as it is now. Rows that left while no event reached the plugin are dropped quietly. */
	async load(): Promise<void> {
		if (this.during) return; // one load at a time; the running one covers this call
		const during = new Map<string, "queued" | "gone">();
		this.during = during;
		let rows: QueueRow[];
		try {
			rows = await this.deps.list();
		} catch (error) {
			this.deps.log("bb Tasks: could not read bb's queue", error);
			this.schedule();
			return;
		} finally {
			this.during = null;
		}
		const now = this.deps.now();
		const touched = new Set<ThreadId>();
		const live = new Set<string>();
		for (const row of rows) {
			// An event during the list is newer than the list: it already applied or removed the row.
			const seen = during.get(row.id);
			if (seen) {
				if (seen === "queued") live.add(row.id);
				continue;
			}
			// bb is dispatching it now: keep what we know until message.dispatched says so.
			if (row.state === "claimed") {
				if (this.rows.has(row.id)) live.add(row.id);
				continue;
			}
			if (notDue(row, now)) continue;
			live.add(row.id);
			if (this.upsert(row)) touched.add(row.threadId);
		}
		for (const [id, t] of this.rows)
			if (!live.has(id) && during.get(id) !== "queued") {
				this.rows.delete(id);
				touched.add(t.wait.thread);
			}
		if (touched.size) this.deps.changed([...touched]);
		this.schedule();
	}

	/** How many rows the tracker holds. */
	get size(): number {
		return this.rows.size;
	}

	queued(row: QueueRow) {
		if (row.state === "claimed") return;
		this.during?.set(row.id, "queued");
		if (notDue(row, this.deps.now())) {
			// Scheduled for later: not a wait. A row that moved back to its schedule stops showing.
			if (this.rows.delete(row.id)) this.deps.changed([row.threadId]);
			return;
		}
		if (this.upsert(row)) this.deps.changed([row.threadId]);
		this.schedule();
	}

	/** bb dropped the thread's queue with the thread (archive, delete): no event per row. */
	dropThread(thread: ThreadId) {
		let dropped = false;
		for (const [id, t] of this.rows)
			if (t.wait.thread === thread) {
				this.rows.delete(id);
				dropped = true;
			}
		if (dropped) this.deps.changed([thread]);
	}

	async dispatched(row: Pick<QueueRow, "id" | "threadId">): Promise<void> {
		this.during?.set(row.id, "gone");
		const t = this.rows.get(row.id);
		if (!t) return;
		this.rows.delete(row.id);
		this.deps.changed([t.wait.thread]);
		const acceptedAt = this.deps.now();
		const counted = t.reasons.some((r) => r.is === "host_full" || r.is === "busy_turn");
		if (!counted || acceptedAt - t.wait.queuedAt < RECORD_MIN_MS) return;
		await this.deps.record({
			id: row.id,
			thread: t.wait.thread,
			from: t.wait.from,
			reasons: t.reasons,
			queuedAt: t.wait.queuedAt,
			acceptedAt,
		});
	}

	cancelled(row: Pick<QueueRow, "id">) {
		this.during?.set(row.id, "gone");
		const t = this.rows.get(row.id);
		if (!t) return;
		this.rows.delete(row.id);
		this.deps.changed([t.wait.thread]);
	}

	/** Waits on the given threads, or all of them, oldest first. */
	waits(threads?: ReadonlySet<ThreadId>): QueueWait[] {
		return [...this.rows.values()]
			.map((t) => t.wait)
			.filter((w) => !threads || threads.has(w.thread))
			.sort((a, b) => a.queuedAt - b.queuedAt);
	}

	dispose() {
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** true when what the UI shows changed. */
	private upsert(row: QueueRow): boolean {
		const reason = queueReason(row.waitingOn, row.state, row.failureReason ?? null);
		const prev = this.rows.get(row.id);
		const wait: QueueWait = {
			id: row.id,
			thread: row.threadId,
			from: row.senderThreadId ?? null,
			reason,
			// A scheduled row waits from when it came due, not from when it was written.
			queuedAt: prev?.wait.queuedAt ?? Math.max(row.createdAt, row.sendAt ?? 0),
		};
		const reasons = prev ? [...prev.reasons] : [];
		if (JSON.stringify(reasons.at(-1)) !== JSON.stringify(reason)) reasons.push(reason);
		this.rows.set(row.id, { wait, reasons: reasons.slice(-8) });
		return !prev || JSON.stringify(prev.wait) !== JSON.stringify(wait);
	}

	private schedule() {
		if (this.disposed || this.timer || !this.rows.size) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.load();
		}, RELOAD_MS);
		this.timer.unref?.();
	}
}
