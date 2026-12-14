// ObClient's retries over a fake fetch and a fake clock: network failures and 429/502/503/504
// for up to three minutes, each retry logged once without the token, and writes that can't be
// repeated answered from the state when an earlier try had landed.
import { describe, expect, it } from "vitest";
import { isObError, NOTIFY_LIMITS, ObClient, ObError, RETRY_FOR, UI_LIMITS } from "../../server/board/client";

const TOKEN = "tok-secret-123";
const who = { token: TOKEN, profile: "lin" };

type Reply = Response | Error;
type Seen = { method: string; path: string; body: unknown };

/** A client whose fetch answers from `script` in order (the last one repeats), on a fake clock. */
function fake(script: (seen: Seen) => Reply) {
	let t = 0;
	const seen: Seen[] = [];
	const logs: string[] = [];
	const waits: number[] = [];
	const fetchFn = async (url: string | URL, init?: RequestInit) => {
		const u = new URL(String(url));
		const s = {
			method: init?.method ?? "GET",
			path: u.pathname.replace(/^\/api\/boards\/b/, ""),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		};
		seen.push(s);
		const r = script(s);
		if (r instanceof Error) throw r;
		return r;
	};
	const client = new ObClient({
		url: "https://ob.test",
		board: "b",
		fetch: fetchFn as typeof fetch,
		log: (m) => logs.push(m),
		now: () => t,
		sleep: async (ms) => {
			waits.push(ms);
			t += ms;
		},
	});
	return { client, seen, logs, waits, elapsed: () => t };
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const dns = () =>
	Object.assign(new TypeError("fetch failed"), {
		cause: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND ob.test" },
	});
const reset = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
const obError = (status: number, code: string) => json(status, { error: { code, message: code } });
const task = (state: string, extra: Record<string, unknown> = {}) => ({
	message: {
		id: "7",
		channel: "tasks/lin",
		text: "T",
		re: null,
		labels: {},
		task: { state, epoch: 3, needs: [], ...extra },
	},
	replies: [],
	cursor: "9",
});

/** Fails the first `n` calls with `fail()`, then answers `ok`. */
const failing = (n: number, fail: () => Reply, ok: () => Reply) => {
	let calls = 0;
	return () => (++calls <= n ? fail() : ok());
};

describe("ObClient retries", () => {
	it("retries DNS failures and resets with backoff, logging each retry once without the token", async () => {
		const f = fake(
			failing(
				6,
				() => dns(),
				() => json(200, { tasks: [], cursor: "1" }),
			),
		);
		const r = await f.client.tasks(who, { channel: "tasks/lin" });
		expect(r).toEqual({ tasks: [], cursor: "1" });
		expect(f.seen).toHaveLength(7);
		expect(f.logs).toHaveLength(6);
		for (const line of f.logs) {
			expect(line).toMatch(/^board GET \/tasks: fetch failed \(ENOTFOUND\); try \d+ in [\d.]+ s$/);
			expect(line).not.toContain(TOKEN);
		}
		expect(f.waits).toEqual([500, 1000, 2000, 4000, 8000, 16000]);
	});

	it("retries 429, 502, 503 and 504", async () => {
		for (const status of [429, 502, 503, 504]) {
			const f = fake(
				failing(
					3,
					() => obError(status, `http_${status}`),
					() => json(200, { events: [], cursor: "4" }),
				),
			);
			expect(await f.client.events(who)).toEqual({ events: [], cursor: "4" });
			expect(f.seen).toHaveLength(4);
		}
	});

	it("gives up after about three minutes with the last failure", async () => {
		const f = fake(() => dns());
		const e = await f.client.tasks(who, {}).catch((x: unknown) => x);
		expect(e).toBeInstanceOf(ObError);
		expect(isObError(e, "network")).toBe(true);
		expect((e as Error).message).not.toContain(TOKEN);
		expect(f.elapsed()).toBeLessThanOrEqual(RETRY_FOR);
		expect(f.elapsed()).toBeGreaterThan(RETRY_FOR - 20_000);
		expect(f.logs).toHaveLength(f.seen.length - 1);
	});

	it("gives a 500 three tries, and doesn't retry a 4xx", async () => {
		const five = fake(() => obError(500, "internal"));
		await expect(five.client.tasks(who, {})).rejects.toThrow(/internal/);
		expect(five.seen).toHaveLength(3);
		const four = fake(() => obError(400, "invalid_request"));
		await expect(four.client.tasks(who, {})).rejects.toThrow(/invalid_request/);
		expect(four.seen).toHaveLength(1);
	});

	it("sends the watchers' long poll and Setup's probe once", async () => {
		const poll = fake(() => dns());
		await expect(poll.client.matches(who, { wait: 30 })).rejects.toThrow(/fetch failed/);
		expect(poll.seen).toHaveLength(1);
		const probe = fake(() => dns());
		await expect(probe.client.me(who, { retry: false })).rejects.toThrow(/fetch failed/);
		expect(probe.seen).toHaveLength(1);
	});

	it("stops waiting when the call is aborted", async () => {
		const ac = new AbortController();
		const client = new ObClient({
			url: "https://ob.test",
			board: "b",
			fetch: (async () => {
				throw dns();
			}) as typeof fetch,
			sleep: (ms, signal) =>
				new Promise((_, reject) => {
					setTimeout(() => ac.abort(new Error("stopped")), 5);
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					void ms;
				}),
		});
		await expect(client.call(who, "GET", "/tasks", { signal: ac.signal })).rejects.toThrow("stopped");
	});

	it("sends a write again with the same idempotency id, and a claim with the same token", async () => {
		const post = fake(
			failing(
				2,
				() => reset(),
				() => json(201, { message: { id: "8" } }),
			),
		);
		await post.client.post(who, { re: "7", text: "Opened PR #42", id: "ui-c1-1" });
		expect(post.seen.map((s) => s.body)).toEqual(Array(3).fill({ re: "7", text: "Opened PR #42", id: "ui-c1-1" }));

		const claim = fake(
			failing(
				1,
				() => obError(503, "unavailable"),
				() => json(200, { task: {}, claim: { epoch: 4, token: "x", until: "z" } }),
			),
		);
		await claim.client.claim(who, "7");
		const [a, b] = claim.seen.map((s) => (s.body as { token: string }).token);
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(b).toBe(a);
	});
});

describe("a scoped client", () => {
	it("retries for its own budget: the notifier's and the UI's are seconds", async () => {
		for (const limits of [NOTIFY_LIMITS, UI_LIMITS]) {
			const f = fake(() => dns());
			const e = await f.client
				.scoped({ retryFor: limits.retryFor })
				.tasks(who, {})
				.catch((x: unknown) => x);
			expect(isObError(e, "network")).toBe(true);
			expect(f.elapsed()).toBeLessThanOrEqual(limits.retryFor);
			expect(f.seen.length).toBeGreaterThan(1);
		}
		// Two UI calls (an answer: post, then unblock) fit well under 30 s.
		expect(2 * UI_LIMITS.callTimeout).toBeLessThan(30_000);
	});

	it("ends a fetch that hangs at its call timeout", async () => {
		const hang = new ObClient({
			url: "https://ob.test",
			board: "b",
			fetch: ((_url: string, init?: RequestInit) =>
				new Promise((_, reject) =>
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
				)) as typeof fetch,
		});
		const t0 = Date.now();
		const e = await hang
			.scoped({ callTimeout: 50 })
			.post(who, { re: "7", text: "Hi", id: "ui-c1-1" })
			.catch((x: unknown) => x);
		expect(isObError(e, "timeout")).toBe(true);
		expect((e as Error).message).toBe("POST /messages: no answer in 0.05 s");
		expect(Date.now() - t0).toBeLessThan(2_000);
	});

	it("is aborted by its signal, in a fetch or in a wait between tries", async () => {
		const ac = new AbortController();
		let fetches = 0;
		const client = new ObClient({
			url: "https://ob.test",
			board: "b",
			fetch: (async () => {
				fetches++;
				throw dns();
			}) as typeof fetch,
		}).scoped({ signal: ac.signal });
		setTimeout(() => ac.abort(new Error("the notifier stopped")), 20);
		await expect(client.events(who)).rejects.toThrow("the notifier stopped");
		expect(fetches).toBe(1);
		// Already aborted: nothing is sent.
		await expect(client.events(who)).rejects.toThrow("the notifier stopped");
		expect(fetches).toBe(1);
	});
});

describe("a write that may have landed", () => {
	/** POST: first try fails below HTTP, the retry gets `conflict`; GETs answer `state`. */
	const landed = (conflict: Response, state: () => Response) => {
		let posts = 0;
		return fake((s) => (s.method === "GET" ? state() : ++posts === 1 ? reset() : conflict));
	};

	it("complete and fail answer the task when it already ended under this claim", async () => {
		const done = landed(obError(409, "claim_lost"), () => json(200, task("completed", { result: "Shipped" })));
		const r = await done.client.complete(who, "7", { epoch: 3, token: "t", result: "Shipped" });
		expect(r.task.task?.state).toBe("completed");
		expect(done.logs.at(-1)).toBe("board POST /tasks/7/complete: an earlier try had landed");

		const failed = landed(obError(409, "claim_lost"), () => json(200, task("failed")));
		expect((await failed.client.fail(who, "7", { epoch: 3, token: "t", reason: "No" })).task.task?.state).toBe(
			"failed",
		);

		// Someone else's claim took it: the conflict stands.
		const lost = landed(obError(409, "claim_lost"), () => json(200, task("claimed", { epoch: 4 })));
		await expect(lost.client.complete(who, "7", { epoch: 3, token: "t" })).rejects.toThrow(/claim_lost/);
	});

	it("cancel, block, a conditional label and an ack", async () => {
		const cancel = landed(obError(409, "task_finished"), () => json(200, task("canceled")));
		expect((await cancel.client.cancel(who, "7", "Gone")).task.task?.state).toBe("canceled");
		const done = landed(obError(409, "task_finished"), () => json(200, task("completed")));
		await expect(done.client.cancel(who, "7", "Gone")).rejects.toThrow(/task_finished/);

		const block = landed(obError(409, "task_blocked"), () =>
			json(200, task("blocked", { blocked: { kind: "review", reason: "Look" } })),
		);
		expect((await block.client.block(who, "7", { kind: "review", reason: "Look" })).task.task?.state).toBe("blocked");
		const other = landed(obError(409, "task_blocked"), () =>
			json(200, task("blocked", { blocked: { kind: "review", reason: "Something else" } })),
		);
		await expect(other.client.block(who, "7", { kind: "review", reason: "Look" })).rejects.toThrow(/task_blocked/);

		const withLabels = (labels: Record<string, string>) => () =>
			json(200, { message: { id: "2", labels }, replies: [], cursor: "9" });
		const label = landed(obError(409, "label_conflict"), withLabels({ orch: "thr_new" }));
		const m = await label.client.label(who, "2", { set: { orch: "thr_new" }, if: { orch: "thr_old" } });
		expect(m.labels.orch).toBe("thr_new");
		const raced = landed(obError(409, "label_conflict"), withLabels({ orch: "thr_someone" }));
		await expect(raced.client.label(who, "2", { set: { orch: "thr_new" }, if: { orch: "thr_old" } })).rejects.toThrow(
			/label_conflict/,
		);

		const ack = landed(obError(404, "no_match"), () => json(200, {}));
		expect(await ack.client.ack(who, "m1", { lease: "l1" })).toEqual({ ok: true });
	});

	it("a conflict on the first try is the answer: nothing had been sent before", async () => {
		const f = fake((s) => (s.method === "GET" ? json(200, task("canceled")) : obError(409, "task_finished")));
		await expect(f.client.cancel(who, "7", "Gone")).rejects.toThrow(/task_finished/);
		expect(f.seen.filter((s) => s.method === "GET")).toHaveLength(0);
	});
});
