// ObClient's answer types against what the local OB actually sends. TypeScript only trusts the
// casts in client.ts, so each method's answer here must carry every field its type declares,
// with the declared JS type. A renamed or reshaped field fails here, not on the live install.
import { afterEach, describe, expect, it } from "vitest";
import type { Board } from "../../server/board/board";
import { CHANNEL } from "../../server/board/vocab";
import { REACTIONS } from "../../shared/model";
import { fileTask, freshBoard, openBoard, who } from "./helpers";

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});

const str = expect.any(String);
const num = expect.any(Number);
const bool = expect.any(Boolean);
const obj = expect.any(Object);
const strOrNull = (v: unknown) => v === null || typeof v === "string";

/** Every field of WireMessage (server/board/vocab.ts). */
function isMessage(m: unknown) {
	expect(m).toMatchObject({
		id: str,
		channel: str,
		text: expect.any(String),
		labels: obj,
		reactions: obj,
		by: { actor: str, principal: str },
		createdAt: str,
		deleted: bool,
		version: num,
		revision: num,
		blocks: expect.any(Array),
		thread: str,
		author: { kind: str, handle: str, name: str },
	});
	const x = m as Record<string, unknown> & { by: { profile: unknown } };
	expect(strOrNull(x.re)).toBe(true);
	expect(strOrNull(x.editedAt)).toBe(true);
	expect(strOrNull(x.by.profile)).toBe(true);
}
function isTask(m: unknown) {
	isMessage(m);
	expect((m as { task: unknown }).task).toMatchObject({
		state: str,
		owner: str,
		by: str,
		needs: expect.any(Array),
		epoch: num,
	});
	const t = (m as { task: Record<string, unknown> }).task;
	for (const k of ["for", "result", "reason"]) expect(strOrNull(t[k]), k).toBe(true);
	expect(t.claim === null || typeof t.claim === "object").toBe(true);
	expect(t.blocked === null || typeof t.blocked === "object").toBe(true);
}
function isSummary(s: unknown) {
	expect(s).toMatchObject({ replies: num });
	const x = s as { message: unknown; last: unknown };
	isTaskOrMessage(x.message);
	if (x.last !== null) isMessage(x.last);
}
const isTaskOrMessage = (m: unknown) => ((m as { task?: unknown }).task ? isTask(m) : isMessage(m));

describe("board.channels", () => {
	it("gives each channel's path as its name, with its thread count", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await fileTask(client, "lin", "Receipt view");
		await fileTask(client, "lin", "Upload flow");
		await fileTask(client, "ops", "Rotate keys");
		await client.post(who.orch("lin"), { channel: CHANNEL.tasks("lin"), text: "A note, not a task" });

		const channels = await board.channels();
		const by = new Map(channels.map((c) => [c.name, c]));
		expect(by.get("tasks/lin")).toEqual({ name: "tasks/lin", threads: 3, lastAt: null });
		expect(by.get("tasks/ops")).toEqual({ name: "tasks/ops", threads: 1, lastAt: null });

		// The same list as OB's own, path for name, and every channel has one.
		const raw = await client.channels(who.user(), { limit: 500 });
		expect(channels.map((c) => [c.name, c.threads])).toEqual(raw.channels.map((c) => [c.path, c.threads]));
		for (const c of channels) expect(c.name).toMatch(/\S/);
	});

	it("pages by OB's next, which is the last path of the page", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		for (const slug of ["aaa", "bbb", "ccc"]) await fileTask(client, slug, "One task");
		const all = await client.channels(who.user(), { limit: 500 });
		expect(all.next).toBeNull();

		const pages: string[][] = [];
		let after: string | undefined;
		for (;;) {
			const page = await client.channels(who.user(), { limit: 1, after });
			for (const c of page.channels) expect(c).toEqual({ path: str, threads: num, messages: num, lastIndex: num });
			pages.push(page.channels.map((c) => c.path));
			if (!page.next) break;
			expect(page.next).toBe(page.channels[page.channels.length - 1]!.path);
			after = page.next;
		}
		expect(pages.flat()).toEqual(all.channels.map((c) => c.path));
		expect(pages.length).toBe(all.channels.length);
	});
});

describe("board.react", () => {
	it("shows each picker emoji as its character, though OB keys it by name", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		const t = await fileTask(client, "lin", "Receipt view");
		for (const emoji of REACTIONS) {
			const row = await board.react(t.id, emoji, true);
			expect(
				row.reactions.find((r) => r.emoji === emoji),
				emoji,
			).toEqual({ emoji, count: 1, mine: true });
		}
		expect((await board.react(t.id, "👍", false)).reactions.map((r) => r.emoji)).not.toContain("👍");

		// An agent reacts by name; a name OB doesn't know shows as :name:, and toggling it works.
		await client.react(who.orch("lin"), t.id, "eyes");
		await client.react(who.orch("lin"), t.id, "ship_it");
		const row = await board.react(t.id, "👀", false);
		expect(row.reactions).toContainEqual({ emoji: "👀", count: 1, mine: false });
		expect(row.reactions).toContainEqual({ emoji: ":ship_it:", count: 1, mine: false });
		const mine = await board.react(t.id, ":ship_it:", true);
		expect(mine.reactions).toContainEqual({ emoji: ":ship_it:", count: 2, mine: true });
	});
});

describe("ObClient answers match OB", () => {
	it("reads", async () => {
		const client = await freshBoard();
		const o = who.orch("lin");
		const me = await client.me(o);
		expect(me).toMatchObject({ actor: str, principal: str, handle: str, name: str, profile: "lin", can: obj });
		expect((await client.me(who.user())).profile).toBeNull();

		const t = await fileTask(client, "lin", "Receipt view");
		const reply = await client.post(o, { re: t.id, text: "Started", id: "c-reply" });
		isMessage(reply);
		expect(reply.re).toBe(t.id);

		const tasks = await client.tasks(o, { channel: CHANNEL.tasks("lin"), state: "all" });
		expect(tasks.cursor).toEqual(str);
		expect(tasks.tasks).toHaveLength(1);
		isSummary(tasks.tasks[0]);
		expect(tasks.tasks[0]!.replies).toBe(1);
		expect(tasks.tasks[0]!.last?.id).toBe(reply.id);

		const threads = await client.threads(o, { channel: CHANNEL.tasks("lin"), limit: 500 });
		expect(threads.cursor).toEqual(str);
		expect(threads.older === null || threads.older === undefined || typeof threads.older === "string").toBe(true);
		isSummary(threads.threads[0]);

		const thread = await client.thread(o, t.id);
		isTask(thread.message);
		expect(thread.replies.map((r) => r.id)).toEqual([reply.id]);
		expect(thread.cursor).toEqual(str);
		expect((await client.message(o, reply.id)).id).toBe(reply.id);

		const events = await client.events(o, { last: 2 });
		expect(events.cursor).toEqual(str);
		expect(events.events.length).toBeGreaterThan(0);
		for (const e of events.events) {
			expect(e).toMatchObject({ cursor: str, type: str, createdAt: str, payload: obj });
			if (e.message) isMessage(e.message);
			if (e.actor) expect(e.actor).toMatchObject({ id: str, kind: str, handle: str, name: str });
		}
		expect(await client.head(o)).toEqual(str);

		expect((await client.posted(o, "c-reply"))?.id).toBe(reply.id);
		expect(await client.posted(o, "c-none")).toBeNull();
	});

	it("writes", async () => {
		const client = await freshBoard();
		const o = who.orch("lin");
		const t = (await client.createTask(o, { channel: CHANNEL.tasks("lin"), text: "A\n\nB", id: "c-1" })).task;
		isTask(t);
		const batch = await client.createTasks(o, CHANNEL.tasks("lin"), [{ text: "C" }, { text: "D" }], "c-batch");
		expect(batch.tasks).toHaveLength(2);
		for (const x of batch.tasks) isTask(x);

		const note = await client.post(o, { channel: CHANNEL.tasks("lin"), text: "Note" });
		expect((await client.edit(o, note.id, { text: "Note 2" })).text).toBe("Note 2");
		expect((await client.label(o, t.id, { set: { a: "b" } })).labels.a).toBe("b");
		// OB keys a reaction by its short name, whatever form it was sent in.
		const reacted = await client.react(o, t.id, "👍");
		expect(Object.keys(reacted.reactions)).toEqual(["thumbs_up"]);
		expect(reacted.reactions.thumbs_up).toHaveLength(1);

		const [a, b] = batch.tasks as [typeof t, typeof t];
		const needs = (await client.needs(o, t.id, [a.id])).task;
		isTask(needs);
		expect(needs.task?.needs).toEqual([a.id]);
		await client.needs(o, t.id, []);
		const held = (await client.block(o, t.id, { kind: "review", reason: "Look" })).task;
		expect(held.task?.blocked).toEqual({ kind: "review", reason: "Look" });
		isTask((await client.unblock(o, t.id)).task);

		const claim = await client.claim(o, t.id);
		isTask(claim.task);
		expect(claim.claim).toEqual({ epoch: num, token: str, until: str });
		expect(claim.task.task?.claim).toMatchObject({ actor: str, until: str });
		const done = (
			await client.complete(o, t.id, { epoch: claim.claim.epoch, token: claim.claim.token, result: "Shipped" })
		).task;
		expect(done.task).toMatchObject({ state: "completed", result: "Shipped" });

		const c2 = await client.claim(o, a.id);
		expect(
			(await client.fail(o, a.id, { epoch: c2.claim.epoch, token: c2.claim.token, reason: "No" })).task.task,
		).toMatchObject({
			state: "failed",
			reason: "No",
		});
		isTask((await client.reopen(o, a.id)).task);
		expect((await client.cancel(o, b.id, "Gone")).task.task?.state).toBe("canceled");
	});

	it("watchers", async () => {
		const client = await freshBoard();
		const bot = who.bot("probe");
		expect(await client.watchers(bot)).toEqual({ watchers: [] });
		const reg = await client.registerWatchers(bot, { work: { tail: "tasks/" } });
		const view = { owner: str, url: null, watch: { work: { tail: "tasks/" } }, hash: str };
		expect(reg).toMatchObject(view);
		const listed = await client.watchers(bot);
		expect(listed.watchers).toHaveLength(1);
		expect(listed.watchers[0]).toMatchObject({ ...view, hash: reg.hash });

		await fileTask(client, "lin", "For the watcher");
		const { matches } = await client.matches(bot, { wait: 5, limit: 10 });
		expect(matches.length).toBeGreaterThan(0);
		for (const m of matches) {
			expect(m).toMatchObject({ id: str, watcher: "work", thread: str, lease: str, attempt: num, event: obj });
			expect(m.event).toMatchObject({ cursor: str, type: str });
		}
		expect(await client.ack(bot, matches[0]!.id, { lease: matches[0]!.lease })).toEqual({ ok: true });
	});

	it("schemas and rules", async () => {
		const client = await freshBoard();
		const u = who.user();
		const schema = { id: str, name: str, version: num, schema: obj, builtIn: bool };
		const reg = await client.registerSchema(u, { name: "c.probe", version: 1, schema: { type: "object" } });
		expect(reg).toMatchObject({
			created: true,
			schema: { ...schema, name: "c.probe", builtIn: false, by: str, at: str },
		});
		expect((await client.registerSchema(u, { name: "c.probe", version: 1, schema: { type: "object" } })).created).toBe(
			false,
		);
		const { schemas } = await client.schemas(u);
		for (const s of schemas) {
			expect(s).toMatchObject(schema);
			expect(strOrNull(s.description) && strOrNull(s.by) && strOrNull(s.at)).toBe(true);
		}
		expect(schemas.map((s) => s.name)).toContain("c.probe");

		const set = await client.setRule(u, { channel: "probe/", root: { number: true } });
		const rule = { channel: "probe/", root: { task: str, blocks: [], number: true }, by: str, at: str };
		expect(set.rule).toMatchObject(rule);
		expect((await client.rules(u)).rules).toContainEqual(expect.objectContaining(rule));
		expect(await client.deleteRule(u, "probe/")).toEqual({ deleted: true });
		expect(await client.deleteRule(u, "probe/")).toEqual({ deleted: false });
	});

	it("admin", async () => {
		const client = await freshBoard();
		expect(await client.createBoard(who.user(), client.board)).toEqual({
			board: client.board,
			url: str,
			created: false,
		});
	});
});
