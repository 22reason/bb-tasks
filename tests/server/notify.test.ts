import { afterEach, describe, expect, it } from "vitest";
import type { Board } from "../../server/board/board";
import { decodeDelivery } from "../../server/board/vocab";
import { type Handled, Notifier, TRIES } from "../../server/notify";
import { fileItem, fileTask, until, who } from "./helpers";
import { drain, fakeSender, pump, setup as openSetup } from "./notify-helpers";

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});
const setup = async () => {
	const s = await openSetup();
	open.push(s.board);
	return s;
};

const outcomes = (h: Handled[]) => h.map((x) => x.outcome);

describe("notifier", () => {
	it("delivers the user's answer to the orchestrator and writes the receipt on the reply", async () => {
		const { client, board } = await setup();
		const fake = fakeSender();
		const n = new Notifier(board, fake.send);
		await n.register();

		// Agent writes: the orchestrator files a task and an item. Both are acked as skip.
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		await pump(n, () => n.handled.length >= 2, "the agent's writes");
		expect(outcomes(n.handled).every((o) => o === "skipped")).toBe(true);
		expect(fake.sent).toEqual([]);

		await until(() => board.p.item(item.id, Date.now()), "the item");
		await board.answer({ id: item.id, action: "pick", option: 1, clientId: "click-n001" });
		await pump(n, () => fake.sent.length === 1, "the answer delivered");
		expect(fake.sent[0]!.thread).toBe("thr_orch");
		expect(fake.sent[0]!.text).toMatch(/^\[bb-tasks\] Answer for /);
		expect(fake.sent[0]!.text).toContain("Upload photos to R2");

		const replies = (await client.allReplies(who.user(), item.id)).replies;
		expect(replies).toHaveLength(1);
		const receipt = decodeDelivery(replies[0]!.labels);
		expect(receipt).toMatchObject({ status: "started", thread: "thr_orch" });

		// The unblock that came with the answer is a notice that the answer already covers: no
		// second send. The plugin's own receipt labels don't match a watcher at all.
		const before = n.handled.length;
		for (let i = 0; i < 3; i++) await n.pullOnce(1);
		expect(n.handled.slice(before).map((h) => `${h.outcome}:${h.why}`)).toEqual(["none:notice"]);
		expect(fake.sent).toHaveLength(1);
		await n.unregister();
	});

	it("a failed send writes a failed receipt, OB hands the match out again, and the retry delivers once", async () => {
		const { client, board } = await setup();
		const fake = fakeSender(1);
		const n = new Notifier(board, fake.send);
		await n.register();
		const item = await fileItem(client, "lin", null);
		await until(() => board.p.item(item.id, Date.now()), "the item");
		await board.answer({ id: item.id, action: "pick", option: 0, clientId: "click-n002" });

		await pump(n, () => outcomes(n.handled).includes("failed"), "the failed send");
		const reply = (await client.allReplies(who.user(), item.id)).replies[0]!;
		expect(decodeDelivery((await client.message(who.user(), reply.id)).labels)).toMatchObject({
			status: "failed",
			thread: "thr_orch",
			error: "bb is restarting",
		});

		// OB retries an error ack after about a second.
		await pump(n, () => fake.sent.length === 1, "the retry");
		expect(decodeDelivery((await client.message(who.user(), reply.id)).labels)).toMatchObject({
			status: "started",
			thread: "thr_orch",
		});
		for (let i = 0; i < 3; i++) await n.pullOnce(1);
		expect(fake.sent).toHaveLength(1);
		await n.unregister();
	});

	it("a dismissal reaches the orchestrator as a notice, once", async () => {
		const { client, board } = await setup();
		const fake = fakeSender();
		const n = new Notifier(board, fake.send);
		await n.register();
		const item = await fileItem(client, "lin", null);
		await until(() => board.p.item(item.id, Date.now()), "the item");
		await board.dismiss(item.id, "Not now", "click-n003");
		await pump(n, () => fake.sent.length >= 1, "the dismissal");
		for (let i = 0; i < 3; i++) await n.pullOnce(1);
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]!.thread).toBe("thr_orch");
		expect(fake.sent[0]!.text).toMatch(/dismiss/i);
		await n.unregister();
	});

	it("Looks good on a held task that had needs sends the answer once, with no notice", async () => {
		const { client, board } = await setup();
		const fake = fakeSender();
		const n = new Notifier(board, fake.send);
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		const orch = who.orch("lin");
		await client.needs(orch, t.id, [item.id]);
		await client.unblock(orch, item.id);
		const c = await client.claim(orch, item.id, { lease: 60 });
		await client.complete(orch, item.id, { epoch: c.claim.epoch, token: c.claim.token, result: "Handled" });
		await client.block(orch, t.id, { kind: "review", reason: "PR #42 is ready" });
		await until(() => board.p.task(t.id, Date.now())?.status.is === "held", "the held task");
		await n.register();
		await drain(n);

		await board.answer({ id: t.id, action: "looks_good", clientId: "click-n005" });
		await pump(n, () => fake.sent.length >= 1, "the answer");
		// The unblock also wrote task.ready; then the orchestrator claims before the match comes in.
		await client.claim(orch, t.id, { lease: 60 });
		await drain(n);
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]!.text).not.toMatch(/outside bb Tasks/);
		await n.unregister();
	});

	it("after OB's last retry the receipt says it gave up", async () => {
		const { client, board } = await setup();
		const fake = fakeSender(TRIES);
		const n = new Notifier(board, fake.send);
		await n.register();
		const item = await fileItem(client, "lin", null);
		await until(() => board.p.item(item.id, Date.now()), "the item");
		await drain(n);
		await board.answer({ id: item.id, action: "pick", option: 0, clientId: "click-n006" });
		const reply = (await client.allReplies(who.user(), item.id)).replies[0]!;
		const receipt = async () => decodeDelivery((await client.message(who.user(), reply.id)).labels);
		await pump(n, () => n.handled.filter((h) => h.outcome === "failed").length === TRIES, "every try", 60_000);
		expect(await receipt()).toMatchObject({ status: "failed", error: "gave up: bb is restarting" });
		for (let i = 0; i < 3; i++) await n.pullOnce(1);
		expect(fake.sent).toEqual([]);
		await n.unregister();
	}, 90_000);

	it("Send again on a failed receipt delivers, and a final receipt is not sent twice", async () => {
		const { client, board } = await setup();
		const fake = fakeSender(1);
		const n = new Notifier(board, fake.send);
		const item = await fileItem(client, "lin", null);
		await until(() => board.p.item(item.id, Date.now()), "the item");
		await board.answer({ id: item.id, action: "pick", option: 1, clientId: "click-n004" });
		const reply = (await client.allReplies(who.user(), item.id)).replies[0]!;

		await expect(n.redeliver(reply.id)).rejects.toThrow(/restarting/);
		expect(decodeDelivery((await client.message(who.user(), reply.id)).labels)?.status).toBe("failed");
		const ok = await n.redeliver(reply.id);
		expect(ok).toMatchObject({ status: "started", thread: "thr_orch" });
		await n.redeliver(reply.id);
		expect(fake.sent).toHaveLength(1);
	});
});
