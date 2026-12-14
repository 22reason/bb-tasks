import { describe, expect, it, vi } from "vitest";
import type { Outcome } from "../../shared/model";
import {
	duration,
	QUEUE_LABEL,
	queueReason,
	queueStopText,
	reasonLabel,
	reasonText,
	taskHistory,
} from "../../shared/queue";
import { type Dispatched, notDue, QueueTracker, type QueueRow, RECORD_MIN_MS, taskForWait } from "../../server/queue";

// The wait bb 0.50.1's concurrency-limit plugin returns, as the row stores it.
const hostFull = (running: number, limit: number, host = "host main") => ({
	kind: "plugin",
	pluginId: "concurrency-limit",
	reason: `${running} of ${limit} running on ${host}`,
});
const busy = { kind: "thread-busy" };

const row = (over: Partial<QueueRow> = {}): QueueRow => ({
	id: "qm_1",
	threadId: "thr_worker00001",
	senderThreadId: "thr_orchlin0001",
	state: "queued",
	waitingOn: busy,
	createdAt: 1_000_000,
	...over,
});

describe("queueReason", () => {
	it("reads the limiter's wait as host full with its numbers and host", () => {
		expect(queueReason(hostFull(15, 15))).toEqual({ is: "host_full", running: 15, limit: 15, host: "main" });
		expect(queueReason(hostFull(20, 20))).toEqual({ is: "host_full", running: 20, limit: 20, host: "main" });
		expect(queueReason(hostFull(4, 4, "all hosts"))).toEqual({
			is: "host_full",
			running: 4,
			limit: 4,
			host: "all hosts",
		});
		// Another plugin's reason appended after the limiter's still reads.
		expect(
			queueReason({ kind: "plugin", pluginId: "concurrency-limit", reason: "15 of 15 running on host main; quota" }),
		).toMatchObject({ is: "host_full", host: "main" });
		// The rendered form "concurrency-limit: ..." too.
		expect(
			queueReason({ kind: "plugin", pluginId: "x", reason: "concurrency-limit: 15 of 15 running on host laptop" }),
		).toMatchObject({ is: "host_full", host: "laptop" });
	});

	it("tells a busy turn apart from a full host", () => {
		expect(queueReason(busy)).toEqual({ is: "busy_turn" });
		expect(reasonText(queueReason(busy))).toBe("busy turn");
		expect(reasonText(queueReason(hostFull(15, 15)))).toBe("host main full, 15 of 15 running");
		expect(reasonLabel(queueReason(hostFull(15, 15)))).toBe("Host full 15/15");
		expect(reasonLabel(queueReason(busy))).toBe("Busy turn");
	});

	it("names other waits in words and never calls them host full", () => {
		expect(queueReason({ kind: "plugin", pluginId: "provider-retry", reason: "rate limited" })).toEqual({
			is: "other",
			text: "provider-retry: rate limited",
		});
		expect(queueReason({ kind: "host-offline", hostName: "laptop" })).toEqual({
			is: "other",
			text: "host laptop is offline",
		});
		expect(queueReason({ kind: "turn-starting" })).toEqual({ is: "other", text: "a turn is starting" });
		expect(queueReason({ kind: "time" })).toEqual({ is: "other", text: "scheduled for later" });
		expect(queueReason(busy, "failed_retrying", "boom")).toEqual({ is: "other", text: "delivery failed: boom" });
		expect(queueReason(null)).toEqual({ is: "other", text: "queued" });
	});

	it("formats durations the way the audit counts them", () => {
		expect(duration(8_000)).toBe("8s");
		expect(duration(83_000)).toBe("1m 23s");
		expect(duration(334_000)).toBe("5m 34s");
		expect(duration(443_000)).toBe("7m 23s");
		expect(duration(3_720_000)).toBe("1h 02m");
		expect(duration(-5)).toBe("0s");
	});
});

function tracker(rows: QueueRow[] = []) {
	let now = 1_000_000;
	const records: Dispatched[] = [];
	const changed: string[][] = [];
	const t = new QueueTracker({
		list: async () => rows,
		now: () => now,
		record: async (d) => {
			records.push(d);
		},
		changed: (threads) => changed.push(threads),
		log: () => {},
	});
	return {
		t,
		records,
		changed,
		at: (ms: number) => {
			now = ms;
		},
		setRows: (next: QueueRow[]) => {
			rows = next;
		},
	};
}

describe("QueueTracker", () => {
	it("shows host-full and busy waits apart, and clears each once bb dispatches it", async () => {
		const q = tracker();
		q.t.queued(row({ id: "qm_host", waitingOn: hostFull(15, 15), createdAt: 1_000_000 }));
		q.t.queued(
			row({ id: "qm_busy", threadId: "thr_orchlin0001", senderThreadId: "thr_worker00001", createdAt: 1_005_000 }),
		);
		expect(q.t.waits().map((w) => [w.id, w.reason.is])).toEqual([
			["qm_host", "host_full"],
			["qm_busy", "busy_turn"],
		]);
		expect(q.changed).toEqual([["thr_worker00001"], ["thr_orchlin0001"]]);

		q.at(1_000_000 + 334_000);
		await q.t.dispatched({ id: "qm_host", threadId: "thr_worker00001" });
		expect(q.t.waits().map((w) => w.id)).toEqual(["qm_busy"]);
		expect(q.records).toEqual([
			{
				id: "qm_host",
				thread: "thr_worker00001",
				from: "thr_orchlin0001",
				reasons: [{ is: "host_full", running: 15, limit: 15, host: "main" }],
				queuedAt: 1_000_000,
				acceptedAt: 1_334_000,
			},
		]);

		await q.t.dispatched({ id: "qm_busy", threadId: "thr_orchlin0001" });
		expect(q.t.waits()).toEqual([]);
		expect(q.records.map((r) => r.id)).toEqual(["qm_host", "qm_busy"]);
		q.t.dispose();
	});

	it("keeps the first queued time across a re-queue and remembers each reason", async () => {
		const q = tracker();
		q.t.queued(row({ id: "qm_1", waitingOn: hostFull(15, 15) }));
		q.t.queued(row({ id: "qm_1", waitingOn: busy, createdAt: 1_200_000 }));
		expect(q.t.waits()[0]).toMatchObject({ queuedAt: 1_000_000, reason: { is: "busy_turn" } });
		q.at(1_400_000);
		await q.t.dispatched({ id: "qm_1", threadId: "thr_worker00001" });
		expect(q.records[0]!.reasons.map((r) => r.is)).toEqual(["host_full", "busy_turn"]);
		q.t.dispose();
	});

	it("records nothing for short waits, other reasons or cancelled rows", async () => {
		const q = tracker();
		q.t.queued(row({ id: "short" }));
		q.t.queued(row({ id: "other", waitingOn: { kind: "turn-starting" } }));
		q.t.queued(row({ id: "gone" }));
		q.at(1_000_000 + RECORD_MIN_MS - 1);
		await q.t.dispatched({ id: "short", threadId: "thr_worker00001" });
		q.at(1_000_000 + 60_000);
		await q.t.dispatched({ id: "other", threadId: "thr_worker00001" });
		q.t.cancelled({ id: "gone" });
		expect(q.records).toEqual([]);
		expect(q.t.waits()).toEqual([]);
		// A dispatch bb reports for a row the tracker never saw changes nothing.
		await q.t.dispatched({ id: "unknown", threadId: "thr_x" });
		expect(q.records).toEqual([]);
		q.t.dispose();
	});

	it("loads bb's queue, drops rows that left without an event and keeps a claimed row it knows", async () => {
		const q = tracker([
			row({ id: "a" }),
			row({ id: "b", waitingOn: hostFull(20, 20) }),
			row({ id: "c", state: "claimed" }),
		]);
		await q.t.load();
		expect(q.t.waits().map((w) => w.id)).toEqual(["a", "b"]);
		q.setRows([row({ id: "b", state: "claimed", waitingOn: hostFull(20, 20) })]);
		await q.t.load();
		expect(q.t.waits().map((w) => w.id)).toEqual(["b"]);
		q.at(1_000_000 + 60_000);
		await q.t.dispatched({ id: "b", threadId: "thr_worker00001" });
		expect(q.records.map((r) => r.id)).toEqual(["b"]);
		q.t.dispose();
	});

	it("filters waits to the threads asked for", () => {
		const q = tracker();
		q.t.queued(row({ id: "a", threadId: "thr_a" }));
		q.t.queued(row({ id: "b", threadId: "thr_b" }));
		expect(q.t.waits(new Set(["thr_b"])).map((w) => w.id)).toEqual(["b"]);
		q.t.dispose();
	});

	it("reloads on a timer only while something waits", async () => {
		vi.useFakeTimers();
		try {
			const list = vi.fn(async () => [] as QueueRow[]);
			const t = new QueueTracker({ list, now: () => 0, record: async () => {}, changed: () => {}, log: () => {} });
			await t.load();
			await vi.advanceTimersByTimeAsync(120_000);
			expect(list).toHaveBeenCalledTimes(1);
			t.queued(row());
			await vi.advanceTimersByTimeAsync(60_000);
			expect(list).toHaveBeenCalledTimes(2);
			t.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("QueueTracker, review fixes", () => {
	it("keeps events that arrive while load() waits on bb's list", async () => {
		let release: (rows: QueueRow[]) => void = () => {};
		const records: Dispatched[] = [];
		let now = 1_000_000;
		const t = new QueueTracker({
			list: () => new Promise<QueueRow[]>((r) => (release = r)),
			now: () => now,
			record: async (d) => {
				records.push(d);
			},
			changed: () => {},
			log: () => {},
		});
		t.queued(row({ id: "old", waitingOn: hostFull(15, 15) }));
		const loading = t.load();
		// While bb answers: a new row is queued and the old one dispatched.
		t.queued(row({ id: "new", createdAt: 1_010_000 }));
		now = 1_100_000;
		await t.dispatched({ id: "old", threadId: "thr_worker00001" });
		// bb's list was taken before both events: it still has "old" and lacks "new".
		release([row({ id: "old", waitingOn: hostFull(15, 15) })]);
		await loading;
		expect(t.waits().map((w) => w.id)).toEqual(["new"]);
		expect(records.map((r) => r.id)).toEqual(["old"]);
		t.dispose();
	});

	it("doesn't show a scheduled row before it is due, and counts its wait from sendAt", async () => {
		const q = tracker();
		const sendAt = 1_000_000 + 3 * 3600_000;
		q.t.queued(row({ id: "later", state: "scheduled", sendAt, waitingOn: { kind: "time" } }));
		expect(q.t.waits()).toEqual([]);
		expect(notDue(row({ waitingOn: { kind: "time" }, sendAt: null }), 0)).toBe(true);
		// Due at sendAt, then held on a full host for 15 s.
		q.at(sendAt);
		q.t.queued(row({ id: "later", state: "waiting", sendAt, waitingOn: hostFull(15, 15) }));
		expect(q.t.waits()[0]).toMatchObject({ queuedAt: sendAt, reason: { is: "host_full" } });
		q.at(sendAt + 15_000);
		await q.t.dispatched({ id: "later", threadId: "thr_worker00001" });
		expect(q.records[0]!.acceptedAt - q.records[0]!.queuedAt).toBe(15_000);
		q.t.dispose();
	});

	it("leaves a scheduled row out of a load", async () => {
		const q = tracker([row({ id: "later", state: "scheduled", sendAt: 9_999_999_999, waitingOn: { kind: "time" } })]);
		await q.t.load();
		expect(q.t.waits()).toEqual([]);
		q.t.dispose();
	});

	it("drops a thread's rows when bb archives or deletes the thread", () => {
		const q = tracker();
		q.t.queued(row({ id: "a", threadId: "thr_a" }));
		q.t.queued(row({ id: "b", threadId: "thr_a" }));
		q.t.queued(row({ id: "c", threadId: "thr_b", senderThreadId: "thr_a" }));
		q.changed.length = 0;
		q.t.dropThread("thr_a");
		expect(q.t.waits().map((w) => w.id)).toEqual(["c"]);
		expect(q.changed).toEqual([["thr_a"]]);
		q.t.dropThread("thr_none");
		expect(q.changed).toEqual([["thr_a"]]);
		q.t.dispose();
	});
});

describe("taskForWait", () => {
	const tasks: Record<string, string> = { thr_worker00001: "5007" };
	const taskOf = (t: string) => tasks[t] ?? null;
	it("puts an instruction to a child and the child's report on the child's task", () => {
		expect(taskForWait({ thread: "thr_worker00001", from: "thr_orchlin0001" }, taskOf)).toBe("5007");
		expect(taskForWait({ thread: "thr_orchlin0001", from: "thr_worker00001" }, taskOf)).toBe("5007");
		expect(taskForWait({ thread: "thr_orchlin0001", from: "thr_main0000001" }, taskOf)).toBeNull();
		expect(taskForWait({ thread: "thr_orchlin0001", from: null }, taskOf)).toBeNull();
	});
});

describe("task history", () => {
	const outcome = (
		messageId: string,
		kind: string,
		text: string,
		at: number,
		thread: string | null = null,
	): Outcome => ({
		messageId,
		kind,
		text,
		thread,
		by: { is: "orchestrator", slug: "lin" },
		at,
	});

	it("picks queue stops, child start, PR, merge SHA, deploy and the final report from outcomes", () => {
		const outcomes = [
			outcome("9", "done", "Receipt view shipped", 9_000),
			outcome("8", "deploy", "Live on production, v1.4.2", 8_000),
			outcome("7", "merge", "Merged PR #42 as 3f2c1ab9e0d4", 7_000),
			outcome("6", "pr", "Opened https://github.com/acme/app/pull/42 with the receipt view", 6_000),
			outcome("5", "queue", "Message waited", 5_000, "thr_orchlin0001"),
			outcome("4", "start", "Worker started", 4_000, "thr_worker00001"),
		];
		const labels: Record<string, Record<string, string>> = {
			"5": {
				[QUEUE_LABEL.reason]: "host_full",
				[QUEUE_LABEL.at]: new Date(1_000).toISOString(),
				[QUEUE_LABEL.accepted]: new Date(5_000).toISOString(),
				[QUEUE_LABEL.from]: "thr_worker00001",
			},
		};
		const h = taskHistory(outcomes, (id) => labels[id] ?? {}, [{ thread: "thr_worker00001", startedAt: 3_000 }]);
		expect(h.queue).toEqual([
			{
				thread: "thr_orchlin0001",
				from: "thr_worker00001",
				reason: "host_full",
				text: "Message waited",
				queuedAt: 1_000,
				acceptedAt: 5_000,
				at: 5_000,
			},
		]);
		// The worker thread started before the start outcome was written.
		expect(h.childStart).toEqual({ at: 3_000, thread: "thr_worker00001", text: null });
		expect(h.pr).toMatchObject({ url: "https://github.com/acme/app/pull/42" });
		expect(h.merge).toMatchObject({ sha: "3f2c1ab9e0d4" });
		expect(h.deploy).toMatchObject({ text: "Live on production, v1.4.2" });
		expect(h.report).toMatchObject({ text: "Receipt view shipped" });
	});

	it("is empty without outcomes or workers, and a merge without a SHA keeps its words", () => {
		expect(taskHistory([], () => ({}), [])).toEqual({
			queue: [],
			childStart: null,
			pr: null,
			merge: null,
			deploy: null,
			report: null,
		});
		const h = taskHistory([outcome("1", "merge", "Merged PR #1234567", 1)], () => ({}), []);
		expect(h.merge).toMatchObject({ sha: null });
	});

	it("writes a queue stop in words with both times", () => {
		const text = queueStopText({
			reasons: [{ is: "host_full", running: 15, limit: 15, host: "main" }, { is: "busy_turn" }],
			queuedAt: Date.UTC(2026, 10, 19, 14, 2, 10),
			acceptedAt: Date.UTC(2026, 10, 19, 14, 7, 44),
			thread: "thr_orchlin0001",
			from: "thr_worker00001",
		});
		expect(text).toBe(
			"Message from thr_worker00001 to thr_orchlin0001 waited 5m 34s in bb's queue (host main full, 15 of 15 running, then busy turn). Queued 2026-11-19T14:02:10.000Z, accepted 2026-11-19T14:07:44.000Z.",
		);
	});
});
