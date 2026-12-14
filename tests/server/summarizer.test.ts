// The summarizer against the local OB: its own writes never schedule another run, and the
// summaries switch gates it whatever bb/config says.
import { afterEach, describe, expect, it } from "vitest";
import { Summarizer, summaryTargets, ThreadCache } from "../../server/bbside";
import type { Board } from "../../server/board/board";
import type { Change } from "../../server/board/projection";
import { LABEL } from "../../server/board/vocab";
import { fileTask, freshBoard, openBoard, project, until, who } from "./helpers";

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});

const MODEL = { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" };

describe("the summarizer", () => {
	it("doesn't schedule a summary for its own summary and outcomes, echoes included", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const t = await fileTask(client, "lin", "Receipt view");
		const head = () => client.head(who.user());
		await until(async () => board.feedCursor === (await head()), "the feed at the head");

		const changes: Change[] = [];
		board.onChange((c) => changes.push(c));
		await board.setSummary(t.id, "The receipt view is built. Nothing needs you.");
		await board.setSummary(t.id, "The receipt view is built and in review. Nothing needs you.");
		await board.outcome(t.id, { kind: "build", text: "Built the receipt view", thread: null, id: "s-o1" });
		await until(async () => board.feedCursor === (await head()), "the feed's echoes");
		const own = changes.filter((c) => c.ids.includes(t.id));
		expect(own.length).toBeGreaterThanOrEqual(3);
		for (const c of own) expect(summaryTargets(board, c)).toEqual([]);

		// Anyone else's write on the task still schedules one.
		changes.length = 0;
		await client.post(who.orch("lin"), { re: t.id, text: "Opened PR #42", labels: { [LABEL.outcome]: "pr" } });
		await until(() => changes.some((c) => summaryTargets(board, c).includes(t.id)), "a summary for the outcome");
	});

	it("stays off while the summaries switch is off, though bb/config has a summary model", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		await board.setConfig({ summaryModel: MODEL });
		const t = await fileTask(client, "lin", "Receipt view");
		await until(() => board.p.isWorkTask(t.id), "the task in the projection");
		const spawned: unknown[] = [];
		const bb = {
			log: { warn() {}, info() {} },
			sdk: {
				threads: {
					spawn: async (x: unknown) => (spawned.push(x), { id: "thr_sum_new" }),
					send: async (x: unknown) => (spawned.push(x), {}),
					update: async () => ({}),
					stop: async () => ({}),
				},
			},
		};
		let on = false;
		const s = new Summarizer(bb as never, board, new ThreadCache(), () => on);
		expect(await s.now(t.id)).toBe(false);
		expect(spawned).toEqual([]);
		s.dispose();
	});
});
