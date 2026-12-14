// The rollback list: everything OB received after the cutover cursor that the old plugin would
// need filed again, against the local OB. Writes come from the agents over OB and from the
// user through the plugin, the way they would after a cutover.
import { afterEach, describe, expect, it } from "vitest";
import type { Board } from "../../server/board/board";
import { isObError } from "../../server/board/client";
import { CHANNEL, LABEL } from "../../server/board/vocab";
import { type SinceRecord, since, sinceText } from "../../server/since";
import { ASK, fileItem, fileTask, freshBoard, openBoard, project, until, who } from "./helpers";

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});

const row = (r: SinceRecord) => {
	const { cursor: _c, at: _a, id: _i, ...rest } = r;
	return rest;
};

describe("since", () => {
	it("lists items, work tasks, outcomes, orders and registry changes after the cursor, in order", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const old = await fileTask(client, "lin", "Before the cutover");
		const from = await client.head(who.user());

		const orch = who.orch("lin");
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		await board.answer({ id: item.id, action: "pick", option: 1, clientId: "s1" });
		const second = await fileItem(client, "lin", t.id, { ...ASK, ask: "Should receipts sync over cellular?" }, "s-i2");
		await board.dismiss(second.id, "Not needed", "s2");
		await client.post(orch, { re: t.id, text: "Opened PR #42", labels: { [LABEL.outcome]: "pr", thread: "thr_w1" } });
		await client.post(orch, { re: t.id, text: "The worker is waiting on CI." });
		await client.label(orch, t.id, { set: { [LABEL.link("thr_w1")]: "worker" } });
		const claim = await client.claim(orch, t.id);
		await client.complete(orch, t.id, { epoch: claim.claim.epoch, token: claim.claim.token, result: "Shipped" });
		await board.cancelTask(old.id, "Superseded", "s3");
		await board.postOrders("Be terse.", null, "s4");
		await board.setProject("proj_lin", "Linden", { orchestrator: "thr_new" });
		await project(board, "proj_ops", "Ops", null);
		await until(() => board.p.projectById.has("proj_ops"), "the new registry root");

		const r = await since(board, from);
		expect(r.board).toBe(client.board);
		expect(r.from).toBe(from);
		expect(r.head).toBe(await client.head(who.user()));
		expect(r.records.map(row)).toEqual([
			{ kind: "task", key: "LIN-2", what: "created: Receipt view", by: "orchestrator lin" },
			{ kind: "item", key: "inbox/lin#1", what: "created (decision)", by: "orchestrator lin", ask: ASK.ask },
			{
				kind: "item",
				key: "inbox/lin#1",
				what: "answered (pick)",
				by: expect.stringMatching(/^user /),
				ask: ASK.ask,
				answer: "Upload photos to R2 (your pick)",
			},
			{
				kind: "item",
				key: "inbox/lin#2",
				what: "created (decision)",
				by: "orchestrator lin",
				ask: "Should receipts sync over cellular?",
			},
			{
				kind: "item",
				key: "inbox/lin#2",
				what: "dismissed",
				by: expect.stringMatching(/^user /),
				ask: "Should receipts sync over cellular?",
				answer: "Dismissed: Not needed",
			},
			{ kind: "outcome", key: "LIN-2", what: "pr: Opened PR #42", by: "orchestrator lin" },
			{ kind: "reply", key: "LIN-2", what: "The worker is waiting on CI.", by: "orchestrator lin" },
			{ kind: "task", key: "LIN-2", what: "set thread.thr_w1=worker", by: "orchestrator lin" },
			{ kind: "task", key: "LIN-2", what: "claimed", by: "orchestrator lin" },
			{ kind: "task", key: "LIN-2", what: "completed: Shipped", by: "orchestrator lin" },
			{
				kind: "task",
				key: "LIN-1",
				what: "cancelled",
				by: expect.stringMatching(/^user /),
				ask: "Before the cutover",
				answer: "Cancelled: Superseded",
			},
			{ kind: "orders", key: "orders", what: "new version: Be terse.", by: expect.stringMatching(/^user /) },
			{ kind: "registry", key: "lin", what: "set orch=thr_new", by: expect.stringMatching(/^user /) },
			{ kind: "registry", key: "ops", what: "added Ops (slug ops, prefix OPS)", by: "bb Tasks (bb)" },
		]);
		// Ids are the roots', in order of the log.
		expect(r.records[0]!.id).toBe(t.id);
		expect(r.records[1]!.id).toBe(item.id);
		const cursors = r.records.map((x) => Number(x.cursor));
		expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
		expect(cursors[0]).toBeGreaterThan(Number(from));

		// One line per record, after the line that says what it covers.
		const lines = sinceText(r).split("\n");
		expect(lines).toHaveLength(r.records.length + 1);
		expect(lines[0]).toBe(
			`${r.records.length} records on board ${client.board} after cursor ${from}, up to ${r.head}.`,
		);
		expect(lines[3]).toMatch(
			/^\S+Z {2}item {2}inbox\/lin#1 \(#\d+\) {2}answered \(pick\) {2}by user \S+ {2}ask "Where should receipt photos live\?" {2}answer "Upload photos to R2 \(your pick\)"$/,
		);
		expect(lines[1]).toMatch(/^\S+Z {2}task {2}LIN-2 \(#\d+\) {2}created: Receipt view {2}by orchestrator lin$/);

		// Read only: listing wrote nothing.
		expect(await client.head(who.user())).toBe(r.head);
	});

	it("is empty at the head, and refuses a cursor OB doesn't have", async () => {
		const client = await freshBoard();
		const board = await openBoard(client, undefined, false);
		open.push(board);
		const head = await client.head(who.user());
		const r = await since(board, head);
		expect(r.records).toEqual([]);
		expect(sinceText(r)).toBe(`0 records on board ${client.board} after cursor ${head}, up to ${head}.`);
		for (const bad of [String(Number(head) + 1000), "nope"]) {
			const e = await since(board, bad).catch((x: unknown) => x);
			expect(isObError(e, "invalid_cursor"), bad).toBe(true);
		}
	});

	it("says when an item is held again, and keeps an agent's own state changes", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		const from = await client.head(who.user());
		await board.answer({ id: item.id, action: "pick", option: 0, clientId: "h1" });
		await client.block(who.orch("lin"), item.id, { kind: "question", reason: "Which bucket?" });
		await until(() => board.p.roots.get(item.id)?.task?.state === "blocked", "the item held again");
		await board.answer({ id: item.id, action: "text", text: "The receipts bucket", clientId: "h2" });
		const c = await client.claim(who.orch("lin"), item.id);
		await client.complete(who.orch("lin"), item.id, {
			epoch: c.claim.epoch,
			token: c.claim.token,
			result: "Moved photos to R2",
		});
		await client.block(who.orch("lin"), t.id, { kind: "review", reason: "PR #42 is ready to review" });
		await client.post(who.orch("lin"), { channel: CHANNEL.tasks("lin"), text: "A note in the channel" });

		const whats = (await since(board, from)).records.map((x) => `${x.key} ${x.what}`);
		expect(whats).toEqual([
			"inbox/lin#1 answered (pick)",
			"inbox/lin#1 held again (question): Which bucket?",
			"inbox/lin#1 answered (text)",
			"inbox/lin#1 claimed",
			"inbox/lin#1 resolved: Moved photos to R2",
			"LIN-1 blocked (review): PR #42 is ready to review",
		]);
	});
	it("pages past OB's 200-row scans that hold nothing it shows", async () => {
		const client = await freshBoard();
		const board = await openBoard(client, undefined, false);
		open.push(board);
		const orch = who.orch("lin");
		const t = await fileTask(client, "lin", "Long claim");
		const c = await client.claim(orch, t.id, { lease: 3600 });
		const from = await client.head(who.user());
		// task.renewed is bookkeeping: GET /events hides it, but each one counts toward a scan.
		for (let i = 0; i < 205; i++)
			await client.call(orch, "POST", `/tasks/${t.id}/renew`, {
				body: { epoch: c.claim.epoch, token: c.claim.token, lease: 3600 },
			});
		const late = await fileTask(client, "lin", "After the renewals");
		const r = await since(board, from);
		expect(r.records.map((x) => [x.id, x.what])).toEqual([[late.id, "created: After the renewals"]]);
		expect(r.head).toBe(await client.head(who.user()));
	});

	it("keeps the keys of roots deleted after the cursor", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const ops = await project(board, "proj_ops", "Ops", null);
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id);
		const from = await client.head(who.user());
		await board.answer({ id: item.id, action: "pick", option: 1, clientId: "d1" });
		const del = (w: ReturnType<typeof who.user>, id: string) =>
			client.call(w, "POST", `/messages/${id}/delete`, { body: {} });
		await del(who.orch("lin"), item.id);
		await del(who.orch("lin"), t.id);
		await del(who.bot("bb"), ops.registryId);
		const r = await since(board, from);
		expect(r.records.map((x) => `${x.key} ${x.what}`)).toEqual([
			"inbox/lin#1 answered (pick)",
			"inbox/lin#1 cancelled: deleted",
			"inbox/lin#1 deleted",
			"LIN-1 cancelled: deleted",
			"LIN-1 deleted",
			"ops removed",
		]);
	});

	it("credits OB, not the task's author, with what OB does on its own", async () => {
		const client = await freshBoard();
		const board = await openBoard(client, undefined, false);
		open.push(board);
		const orch = who.orch("lin");
		const first = await fileTask(client, "lin", "First");
		const second = await fileTask(client, "lin", "Second");
		await client.needs(orch, second.id, [first.id]);
		const from = await client.head(who.user());
		const c = await client.claim(orch, first.id);
		await client.complete(orch, first.id, { epoch: c.claim.epoch, token: c.claim.token, result: "Done" });
		const r = await since(board, from);
		expect(r.records.map((x) => `#${x.id} ${x.what} by ${x.by}`)).toEqual([
			`#${first.id} claimed by orchestrator lin`,
			`#${first.id} completed: Done by orchestrator lin`,
			`#${second.id} ready by OB`,
		]);
	});

	it("drops only the one event a creation or an answer implies", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const orch = who.orch("lin");
		const t = await fileTask(client, "lin", "Receipt view");
		const from = await client.head(who.user());
		// Created, then the agent unblocks it without an answer and holds it again.
		const a = await fileItem(client, "lin", t.id, undefined, "dd-a");
		await client.unblock(orch, a.id);
		await client.block(orch, a.id, { kind: "decision", reason: "Still open" });
		// Answered, held again, then the agent unblocks it itself.
		const b = await fileItem(client, "lin", t.id, undefined, "dd-b");
		await until(() => board.p.roots.get(b.id)?.task?.state === "blocked", "item b");
		await board.answer({ id: b.id, action: "pick", option: 0, clientId: "dd1" });
		await client.block(orch, b.id, { kind: "question", reason: "Which bucket?" });
		await client.unblock(orch, b.id);
		const whats = (await since(board, from)).records.map((x) => `${x.key} ${x.what}`);
		expect(whats).toEqual([
			"inbox/lin#1 created (decision)",
			"inbox/lin#1 unblocked",
			"inbox/lin#1 held again (decision): Still open",
			"inbox/lin#2 created (decision)",
			"inbox/lin#2 answered (pick)",
			"inbox/lin#2 held again (question): Which bucket?",
			"inbox/lin#2 unblocked",
		]);
	});

	it("leaves out notes in tasks/ and inbox/ that aren't tasks, and says what assigned and needs changed", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const orch = who.orch("lin");
		const t = await fileTask(client, "lin", "Receipt view");
		const other = await fileTask(client, "lin", "Upload flow");
		const note = await client.post(orch, { channel: CHANNEL.tasks("lin"), text: "A note" });
		const from = await client.head(who.user());
		await client.edit(orch, note.id, { text: "A note, edited" });
		await client.label(orch, note.id, { set: { color: "red" } });
		await client.call(orch, "POST", `/messages/${note.id}/delete`, { body: {} });
		await client.needs(orch, t.id, [other.id]);
		await client.call(orch, "POST", `/tasks/${t.id}/assign`, { body: { for: "ob:bot:bb-orch+lin" } });
		const whats = (await since(board, from)).records.map((x) => `${x.key} ${x.what}`);
		expect(whats).toEqual(["LIN-1 needs LIN-2", "LIN-1 assigned to orchestrator lin"]);
	});
});
