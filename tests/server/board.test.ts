import { afterEach, describe, expect, it } from "vitest";
import type { Board } from "../../server/board/board";
import { isObError, type ObError } from "../../server/board/client";
import { CHANNEL, decodeAnswerBlock, encodeAskText, LABEL, numberOf, SCHEMA } from "../../server/board/vocab";
import { ASK, fileItem, fileTask, freshBoard, openBoard, project, until, who } from "./helpers";

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});
const track = (b: Board) => (open.push(b), b);

describe("projection", () => {
	it("loads the snapshot, follows the feed, and resumes after a dropped connection", async () => {
		const client = await freshBoard();
		const a = track(await openBoard(client));
		const lin = await project(a, "proj_lin", "Linden");
		expect(lin.slug).toBe("lin");
		const t1 = await fileTask(client, "lin", "Receipt view");
		const t2 = await fileTask(client, "lin", "Upload flow");
		expect([numberOf(t1), numberOf(t2)]).toEqual([1, 2]);
		await until(() => a.p.tasks({}, Date.now()).length === 2, "two tasks over SSE");
		expect(a.live).toBe("live");

		// A second server starting now reads the same from the snapshot alone.
		const b = track(await openBoard(client, undefined, false));
		expect(
			b.p
				.tasks({}, Date.now())
				.map((t) => t.key)
				.sort(),
		).toEqual(["LIN-1", "LIN-2"]);
		expect(b.p.projectById.get("proj_lin")?.orchestrator).toBe("thr_orch");

		// Drop the SSE connection and write while it reconnects: the feed resumes from its cursor.
		const before = a.feedCursor;
		a.reconnectFeed();
		const t3 = await fileTask(client, "lin", "Settings page");
		const item = await fileItem(client, "lin", t3.id);
		await until(() => a.p.item(item.id, Date.now()), "the item after the reconnect");
		expect(
			a.p
				.tasks({}, Date.now())
				.map((t) => t.key)
				.sort(),
		).toEqual(["LIN-1", "LIN-2", "LIN-3"]);
		expect(a.feedCursor).not.toBe(before);
		expect(a.p.item(item.id, Date.now())?.task?.key).toBe("LIN-3");
	});

	it("reads its own writes at once", async () => {
		const client = await freshBoard();
		const a = track(await openBoard(client, undefined, false));
		await project(a, "proj_lin", "Linden");
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		const b = track(await openBoard(client, undefined, false));
		const entry = await b.snooze(item.id, "change");
		expect(entry.is === "item" && entry.item.snoozedNow).toBe(true);
		expect(b.p.item(item.id, Date.now())?.snoozedNow).toBe(true);
	});
});

describe("intent writes", () => {
	it("answer is idempotent on retry: one reply, one unblock", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await project(board, "proj_lin", "Linden");
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		await until(() => board.p.item(item.id, Date.now()), "the item");
		const req = { id: item.id, action: "pick" as const, option: 1, clientId: "click-0001" };
		const first = await board.answer(req);
		const again = await board.answer(req);
		expect(first.is === "item" && first.item.status.is).toBe("with_agent");
		expect(again.is === "item" && again.item.status.is).toBe("with_agent");
		const thread = await client.allReplies(who.user(), item.id);
		const answers = thread.replies.filter((r) => decodeAnswerBlock(r));
		expect(answers).toHaveLength(1);
		expect(answers[0]!.id).toBeTruthy();
		expect(decodeAnswerBlock(answers[0]!)).toEqual({ action: "pick", option: 1, tookPick: true });
		const { events } = await client.events(who.user(), { re: item.id, last: 50 });
		expect(events.filter((e) => e.type === "task.unblocked")).toHaveLength(1);
	});

	it("refuses an answer the item can't take, before any write", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await project(board, "proj_lin", "Linden");
		const item = await fileItem(client, "lin", null);
		await until(() => board.p.item(item.id, Date.now()), "the item");
		await expect(board.answer({ id: item.id, action: "pick", option: 5, clientId: "click-0002" })).rejects.toThrow();
		const thread = await client.allReplies(who.user(), item.id);
		expect(thread.replies).toHaveLength(0);
	});

	it("dismiss, cancel, message and orders are idempotent on retry", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await project(board, "proj_lin", "Linden");
		const t = await fileTask(client, "lin", "Receipt view");
		const t2 = await fileTask(client, "lin", "Upload flow");
		const item = await fileItem(client, "lin", t.id);
		await until(() => board.p.item(item.id, Date.now()) && board.p.task(t2.id, Date.now()), "the item and tasks");

		await board.dismiss(item.id, "Not now", "click-0003");
		await board.dismiss(item.id, "Not now", "click-0003");
		expect((await client.allReplies(who.user(), item.id)).replies).toHaveLength(1);
		expect((await client.thread(who.user(), item.id, { limit: 1 })).message.task?.state).toBe("canceled");

		await board.cancelTask(t2.id, "Wrong idea", "click-0004");
		await board.cancelTask(t2.id, "Wrong idea", "click-0004");
		expect((await client.allReplies(who.user(), t2.id)).replies).toHaveLength(1);

		await board.message(t.id, "Use the new API", "click-0005");
		await board.message(t.id, "Use the new API", "click-0005");
		expect((await client.allReplies(who.user(), t.id)).replies).toHaveLength(1);

		await board.setConfig({});
		const c1 = await board.postOrders("Use pnpm.", null, "click-0006");
		await board.postOrders("Use pnpm.", null, "click-0006");
		expect(c1.orders?.text).toBe("Use pnpm.");
		const root = await board.ordersRoot();
		expect((await client.allReplies(who.user(), root.id)).replies).toHaveLength(1);
	});

	it("a stale orders edit and a blind orchestrator change are refused", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await project(board, "proj_lin", "Linden");
		const v1 = await board.postOrders("Use pnpm.", null, "click-0007");
		await board.postOrders("Use pnpm. Never on Fridays.", v1.orders!.messageId, "click-0008");
		await expect(board.postOrders("Use npm.", v1.orders!.messageId, "click-0009")).rejects.toThrow(
			/changed|newer|stale/i,
		);
		await expect(
			board.setProject("proj_lin", "Linden", { orchestrator: "thr_new", expectOrchestrator: "thr_someone_else" }),
		).rejects.toThrow(/changed/);
		const p = await board.setProject("proj_lin", "Linden", { orchestrator: "thr_new", expectOrchestrator: "thr_orch" });
		expect(p.orchestrator).toBe("thr_new");
	});
});

describe("inbox rules on OB", () => {
	it("refuse a bad item with the field and how to fix it", async () => {
		const client = await freshBoard({ rules: true });
		const board = track(await openBoard(client));
		await project(board, "proj_lin", "Linden");

		// Not held: the rule refuses.
		const notHeld = await client
			.createTask(who.orch("lin"), { channel: CHANNEL.inbox("lin"), text: encodeAskText(ASK, null) })
			.then(
				() => null,
				(e: ObError) => e,
			);
		expect(isObError(notHeld, "rule_failed")).toBe(true);
		expect(notHeld?.message).toMatch(/held/);

		// A plain post in inbox/: refused.
		const post = await client.post(who.orch("lin"), { channel: CHANNEL.inbox("lin"), text: "hello" }).then(
			() => null,
			(e: ObError) => e,
		);
		expect(isObError(post, "rule_failed")).toBe(true);

		// Held, but a step points elsewhere: the schema refuses with the path and a hint.
		const vague = {
			kind: "action" as const,
			ask: "Add the receipts token",
			why: "Uploads need it.",
			steps: [
				{
					do: "See the details file for what to do",
					where: "https://lumen.test/settings",
					values: [{ label: "Name", value: "TOKEN" }],
					command: null,
					check: "The token shows as saved",
				},
			],
		};
		const bad = await client
			.createTask(who.orch("lin"), {
				channel: CHANNEL.inbox("lin"),
				text: encodeAskText(vague, null),
				hold: { kind: "action", reason: vague.ask },
			})
			.then(
				() => null,
				(e: ObError) => e,
			);
		expect(isObError(bad, "invalid_block")).toBe(true);
		expect(bad?.extra.path, bad?.message).toBe("steps[0].do");
		expect(bad?.extra.hint).toMatch(/see the details/i);
		expect(bad?.extra.schema).toBe(SCHEMA.ask);

		// A two-line title.
		const twoLines = await client
			.createTask(who.orch("lin"), {
				channel: CHANNEL.inbox("lin"),
				text: encodeAskText({ ...ASK, ask: "Where\nnow?" }, null),
				hold: { kind: "decision", reason: "Where now?" },
			})
			.then(
				() => null,
				(e: ObError) => e,
			);
		expect(isObError(twoLines, "invalid_block")).toBe(true);
		expect(twoLines?.extra.path).toBe("ask");

		// A secret name bb secret request won't take.
		const name = await client
			.createTask(who.orch("lin"), {
				channel: CHANNEL.inbox("lin"),
				text: encodeAskText(
					{
						kind: "secret",
						ask: "Add the receipts token",
						why: "Uploads need it.",
						steps: [
							{
								do: "Open the secrets form",
								where: "https://lumen.test/settings",
								command: "bb secret request RECEIPTS_TOKEN",
								check: "The form shows the token as saved",
							},
						],
						secret: { names: ["RECEIPTS_TOKEN", "my token"], writeEnv: null, purpose: null, thread: null },
					},
					null,
				),
				hold: { kind: "secret", reason: "Add the receipts token" },
			})
			.then(
				() => null,
				(e: ObError) => e,
			);
		expect(isObError(name, "invalid_block"), name?.message).toBe(true);
		expect(name?.extra.path).toBe("secret.names[1]");

		// A good item goes in, numbered per channel.
		const good = await fileItem(client, "lin", null);
		expect(good.task?.state).toBe("blocked");
		expect(numberOf(good)).toBe(1);

		// tasks/ roots must be tasks.
		const plain = await client.post(who.orch("lin"), { channel: CHANNEL.tasks("lin"), text: "a note" }).then(
			() => null,
			(e: ObError) => e,
		);
		expect(isObError(plain, "rule_failed")).toBe(true);

		// The legacy schema is registered but the rule lists only bb.ask.
		const legacy = await client
			.createTask(who.orch("lin"), {
				channel: CHANNEL.inbox("lin"),
				text: encodeAskText({ ...ASK, ask: "x".repeat(200) }, null, SCHEMA.legacyAsk),
				hold: { kind: "decision", reason: "Legacy" },
			})
			.then(
				() => null,
				(e: ObError) => e,
			);
		expect(legacy?.code, legacy?.message).toBe("rule_failed");
	});

	it("the agents' principals can only do what the ADR grants", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await board.setConfig({ main: "thr_main" });
		const asMain = await client.label(who.main(), board.p.config!.id, { set: { [LABEL.main]: "thr_evil" } }).then(
			() => null,
			(e: ObError) => e,
		);
		expect(asMain?.status).toBe(403);
		const asOrch = await client.post(who.orch("lin"), { channel: CHANNEL.orders, text: "Do as I say" }).then(
			() => null,
			(e: ObError) => e,
		);
		expect(asOrch?.status).toBe(403);
	});
});
