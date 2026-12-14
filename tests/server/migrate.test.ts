import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apply, type Legacy, plan, readLegacy, reconcile } from "../../server/migrate";
import { CHANNEL, LABEL } from "../../server/board/vocab";
import { WATCH } from "../../server/notify";
import { buildLegacyDb, FIXTURE } from "../fixtures/legacy-db";
import { freshBoard, openBoard, tokens, who } from "./helpers";

let dir: string;
let legacy: Legacy;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "bb-tasks-migrate-"));
	const db = join(dir, "copy.sqlite");
	buildLegacyDb(db);
	legacy = await readLegacy(db);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const all = () => {
	const t = tokens();
	return { user: t.user, bot: t.bot, main: t.main ?? null, orch: t.orch ?? null };
};

describe("migration against OB", () => {
	it("imports the fixture, reconciles with zero differences, and a rerun writes nothing", async () => {
		const client = await freshBoard();
		const p = plan(legacy);
		const first = await apply(client, all(), p);
		expect(first.failed).toEqual([]);
		expect(first.written).toBeGreaterThan(0);

		const rec = await reconcile(client, { token: tokens().bot, profile: "bb" }, legacy);
		expect(rec.differences).toEqual([]);
		expect(rec.counts.tasks).toEqual({ old: FIXTURE.tasks.length, ob: FIXTURE.tasks.length });
		expect(rec.counts.items).toEqual({ old: FIXTURE.items.length, ob: FIXTURE.items.length });

		const again = await apply(client, all(), p);
		expect(again).toEqual({ written: 0, skipped: p.steps.length, failed: [] });

		// The projection reads the imported board: keys, the gap and the inbox are where they were.
		const board = await openBoard(client, undefined, false);
		try {
			const keys = board.p.tasks({}, Date.now()).map((t) => t.key);
			expect(keys).toContain("LIN-10");
			expect(keys).not.toContain("LIN-4");
			expect(keys).toContain("HAR-2");
			expect(board.p.configView().main).toBe("thr_main");
			expect(board.p.configView().orders?.text).toBe(FIXTURE.config.orchestratorInstructions);
		} finally {
			board.close();
		}
	});

	it("makes derived waits real, and the reconcile checks them", async () => {
		const client = await freshBoard();
		expect((await apply(client, all(), plan(legacy))).failed).toEqual([]);
		const tasks = await client.allTasks(who.user(), "tasks/");
		const items = await client.allTasks(who.user(), "inbox/");
		const byOld = (old: string) => [...tasks, ...items].find((t) => t.message.labels[LABEL.migId] === old)!.message;
		expect(byOld("tsk_lin1").task?.needs).toEqual([byOld("ibx_derived").id]);
		expect(byOld("tsk_har2").task?.needs).toEqual([]);
		// Drop the wait on OB: the reconcile says so.
		await client.needs(who.orch("lin"), byOld("tsk_lin1").id, []);
		const rec = await reconcile(client, { token: tokens().bot, profile: "bb" }, legacy);
		expect(rec.differences.some((d) => d.startsWith("task LIN-1 needs"))).toBe(true);
	});

	it("keeps the old summarizer thread as history, and takes it off a board an older import gave it to", async () => {
		const client = await freshBoard();
		const p = plan(legacy);
		await apply(client, all(), p);
		const registry = async () =>
			(await client.allThreads(who.user(), CHANNEL.projects)).find(
				(t) => t.message.labels[LABEL.project] === "proj_lin",
			)!.message;
		let root = await registry();
		expect(root.labels[LABEL.summarizer]).toBeUndefined();
		expect(root.labels[LABEL.migSummarizer]).toBe("thr_sum");
		// An import before this fix put the old thread where the new summarizer reads it.
		await client.label(who.bot("bb"), root.id, { set: { [LABEL.summarizer]: "thr_sum" } });
		await apply(client, all(), p);
		root = await registry();
		expect(root.labels[LABEL.summarizer]).toBeUndefined();
		// A thread the new summarizer spawned stays.
		await client.label(who.bot("bb"), root.id, { set: { [LABEL.summarizer]: "thr_sum_new" } });
		expect(await apply(client, all(), p)).toMatchObject({ written: 0 });
		expect((await registry()).labels[LABEL.summarizer]).toBe("thr_sum_new");
		expect((await reconcile(client, { token: tokens().bot, profile: "bb" }, legacy)).differences).toEqual([]);
	});

	it("refuses to import while the plugin's watchers are registered", async () => {
		const client = await freshBoard();
		await client.registerWatchers({ token: tokens().bot }, { ...WATCH });
		await expect(apply(client, all(), plan(legacy))).rejects.toThrow(/watchers/);
		expect((await client.allTasks(who.user(), "tasks/")).length).toBe(0);
		// Unregistered, the import goes in.
		await client.registerWatchers({ token: tokens().bot }, {});
		expect((await apply(client, all(), plan(legacy))).failed).toEqual([]);
	});

	it("refuses to import while the inbox rules are on", async () => {
		const client = await freshBoard({ rules: true });
		await expect(apply(client, all(), plan(legacy))).rejects.toThrow(/rules off/);
		expect((await client.allTasks(who.user(), "tasks/")).length).toBe(0);
	});
});
