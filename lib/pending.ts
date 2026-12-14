// Answers wait UNDO_MS before they go, so `u` is a real undo with no board
// support. The row leaves the list at once; the send fires at the deadline, at
// once when the page is hidden, and never twice. A failed send puts the row
// back with the server's words. One queue per RPC client, outside React, so
// leaving the page doesn't drop an answer.
import { UNDO_MS } from "../shared/contract";
import { errorText } from "./format";

export type PendingAnswer = {
	/** The inbox entry (item id, or the held task's id). */
	entryId: string;
	/** What the undo bar says: "Keep photos on the phone". */
	words: string;
	due: number;
};

export type QueueState = {
	pending: PendingAnswer[];
	/** Sent and accepted; hidden until the list stops showing them as waiting. */
	sent: ReadonlySet<string>;
	/** Sends that failed, by entry id. The card shows the text. */
	failed: Readonly<Record<string, string>>;
};

type Held = PendingAnswer & {
	timer: ReturnType<typeof setTimeout>;
	send: () => Promise<unknown>;
};

export class AnswerQueue {
	private held: Held[] = [];
	private state: QueueState = { pending: [], sent: new Set(), failed: {} };
	private listeners = new Set<() => void>();
	constructor(
		private readonly onSent: () => void = () => {},
		private readonly delay = UNDO_MS,
		private readonly clock: () => number = Date.now,
	) {}

	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};
	getState = () => this.state;

	private emit(next: Partial<QueueState>) {
		this.state = {
			...this.state,
			...next,
			pending: this.held.map(({ entryId, words, due }) => ({
				entryId,
				words,
				due,
			})),
		};
		for (const listener of this.listeners) listener();
	}

	/** Holds an answer. A second answer to the same entry replaces the first. */
	hold(entryId: string, words: string, send: () => Promise<unknown>) {
		this.drop(entryId);
		const due = this.clock() + this.delay;
		const timer = setTimeout(() => void this.fire(entryId), this.delay);
		this.held.push({ entryId, words, due, timer, send });
		const failed = { ...this.state.failed };
		delete failed[entryId];
		this.emit({ failed });
	}

	private drop(entryId: string): Held | null {
		const index = this.held.findIndex((entry) => entry.entryId === entryId);
		if (index < 0) return null;
		const [entry] = this.held.splice(index, 1);
		if (entry) clearTimeout(entry.timer);
		return entry ?? null;
	}

	/** Takes back the newest held answer. Null when nothing is held (it already went). */
	undo(entryId?: string): string | null {
		const entry = entryId
			? this.drop(entryId)
			: this.held.length
				? this.drop(this.held[this.held.length - 1]!.entryId)
				: null;
		if (!entry) return null;
		this.emit({});
		return entry.entryId;
	}

	private async fire(entryId: string) {
		const entry = this.drop(entryId);
		if (!entry) return;
		// Hidden from the list while it is in flight and after it lands.
		const sending = new Set(this.state.sent);
		sending.add(entryId);
		this.emit({ sent: sending });
		try {
			await entry.send();
			this.onSent();
		} catch (cause) {
			const sent = new Set(this.state.sent);
			sent.delete(entryId);
			this.emit({
				sent,
				failed: { ...this.state.failed, [entryId]: errorText(cause) },
			});
		}
	}

	/** Sends every held answer now: the page is going away. */
	flush(): Promise<void> {
		const ids = this.held.map((entry) => entry.entryId);
		return Promise.all(ids.map((id) => this.fire(id))).then(() => {});
	}

	/** The list no longer shows these as waiting, so stop hiding them. */
	settle(waitingIds: ReadonlySet<string>) {
		if (![...this.state.sent].some((id) => !waitingIds.has(id))) return;
		this.emit({
			sent: new Set([...this.state.sent].filter((id) => waitingIds.has(id))),
		});
	}

	clearFailure(entryId: string) {
		if (!(entryId in this.state.failed)) return;
		const failed = { ...this.state.failed };
		delete failed[entryId];
		this.emit({ failed });
	}
}
