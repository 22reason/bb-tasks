import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fitItem, type Legacy, plan, readLegacy, type Step } from "../../server/migrate";
import { LABEL, SCHEMA } from "../../server/board/vocab";
import { buildLegacyDb, FIXTURE } from "../fixtures/legacy-db";

let dir: string;
let legacy: Legacy;
let steps: Step[];

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "bb-tasks-legacy-"));
	const db = join(dir, "copy.sqlite");
	buildLegacyDb(db);
	const before = statSync(db).mtimeMs;
	legacy = await readLegacy(db);
	expect(statSync(db).mtimeMs).toBe(before);
	steps = plan(legacy).steps;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const byKey = (key: string) => steps.find((s) => s.key === key);

describe("readLegacy", () => {
	it("reads every table of the old store", () => {
		expect(legacy.config?.mainThreadId).toBe("thr_main");
		expect(legacy.projects).toHaveLength(FIXTURE.projects.length);
		expect(legacy.tasks).toHaveLength(FIXTURE.tasks.length);
		expect(legacy.links).toHaveLength(FIXTURE.links.length);
		expect(legacy.outcomes).toHaveLength(FIXTURE.outcomes.length);
		expect(legacy.items).toHaveLength(FIXTURE.items.length);
		expect(legacy.messages).toHaveLength(FIXTURE.messages.length);
	});
});

describe("plan", () => {
	it("is pure: the same rows give the same steps", () => {
		expect(plan(legacy)).toEqual(plan(legacy));
		expect(plan(legacy).problems).toEqual([]);
	});

	it("uses one idempotency id per step, mig-<old id>-<step> or the project root's", () => {
		const keys = steps.map((s) => s.key);
		expect(new Set(keys).size).toBe(keys.length);
		for (const k of keys) expect(k).toMatch(/^(mig-.+-[a-z]+|bb-project-.+)$/);
	});

	it("puts the registry first, then tasks per project in key order with gaps filled", () => {
		const firstTask = steps.findIndex((s) => s.op === "task" || s.op === "placeholder");
		expect(steps.slice(0, firstTask).map((s) => s.op)).toEqual(["config", "orders", "project", "project"]);
		const lin = steps.flatMap((s) =>
			(s.op === "task" || s.op === "placeholder") && s.projectId === "proj_lin" ? [s.number] : [],
		);
		expect(lin).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(byKey("mig-proj_lin-4-gap")?.op).toBe("placeholder");
		const har = steps.flatMap((s) => (s.op === "task" && s.projectId === "proj_har" ? [s.number] : []));
		expect(har).toEqual([1, 2]);
	});

	it("writes each record as the identity that would have written it", () => {
		const who = (key: string) => {
			const s = byKey(key);
			return s && "who" in s ? s.who : null;
		};
		expect(who("mig-tsk_lin1-task")).toEqual({ role: "orch", profile: "@proj_lin" });
		expect(who("mig-tsk_har1-task")).toEqual({ role: "main", profile: "main" });
		expect(who("mig-out_1-outcome")).toEqual({ role: "orch", profile: "@proj_lin" });
		expect(who("mig-out_2-outcome")).toEqual({ role: "bot", profile: "summary" });
		expect(who("mig-out_4-outcome")).toEqual({ role: "bot", profile: "bb" });
		expect(who("mig-tsk_lin7-summary")).toEqual({ role: "bot", profile: "summary" });
		expect(who("mig-msg_1-message")).toEqual({ role: "user", profile: null });
		expect(who("mig-ibx_decision-item")).toEqual({ role: "orch", profile: "@proj_lin" });
		expect(who("mig-ibx_approval-item")).toEqual({ role: "bot", profile: "bb" });
		expect(who("mig-ibx_failed-item")).toEqual({ role: "bot", profile: "bb" });
		expect(who("mig-ibx_main-item")).toEqual({ role: "main", profile: "main" });
		expect(who("mig-ibx_har-item")).toEqual({ role: "main", profile: "main" });
		expect(who("mig-ibx_review-answer")).toEqual({ role: "user", profile: null });
		expect(who("mig-ibx_question-cancel")).toEqual({ role: "user", profile: null });
	});

	it("carries the original times and old ids as labels", () => {
		const t = byKey("mig-tsk_lin2-task");
		expect(t?.op === "task" && t.labels[LABEL.migAt]).toBe(
			new Date(FIXTURE.tasks[1]!.createdAt as number).toISOString(),
		);
		expect(t?.op === "task" && t.labels[LABEL.migId]).toBe("tsk_lin2");
		expect(t?.op === "task" && t.labels[LABEL.link("thr_w2")]).toBe("worker");
		const own = byKey("mig-tsk_lin7-task");
		expect(own?.op === "task" && own.labels[LABEL.link("thr_own")]).toBe("owner");
	});

	it("fits items to bb.ask@1, else bb.legacy-ask@1", () => {
		const p = plan(legacy);
		expect(p.fit.legacy).toBe(1);
		expect(p.fit.ask).toBe(FIXTURE.items.length - 1);
		const legacyItem = byKey("mig-ibx_legacy-item");
		expect(legacyItem?.op === "item" && legacyItem.text).toContain(`json#${SCHEMA.legacyAsk}`);
		const long = FIXTURE.items.find((i) => i.id === "ibx_longtitle")!;
		const fit = fitItem(long as never);
		expect(fit.schema).toBe(SCHEMA.ask);
		expect(fit.ask.length).toBeLessThanOrEqual(120);
		expect(fit.text).toContain(long.ask as string);
		expect(fit.text).toContain("Five. Six.");
	});

	it("makes a task wait on its waiting items the way the old views derived it", () => {
		// LIN-1 is stored queued, never set: the old views showed it waiting on ibx_derived.
		const lin1 = byKey("mig-tsk_lin1-needs");
		expect(lin1?.op === "needs" && lin1.needs).toEqual([{ old: "ibx_derived" }]);
		// LIN-3 is stored needs: its blocking item first, as before.
		const lin3 = byKey("mig-tsk_lin3-needs");
		expect(lin3?.op === "needs" && lin3.needs).toEqual([{ old: "ibx_decision" }]);
		// HAR-2's state was set by its orchestrator: a waiting item doesn't change it.
		expect(byKey("mig-tsk_har2-needs")).toBeUndefined();
		// Failed and finished tasks never wait.
		expect(byKey("mig-tsk_lin8-needs")).toBeUndefined();
		expect(plan(legacy).derived).toEqual(["LIN-1"]);
	});

	it("keeps the old summarizer thread as history only", () => {
		const s = byKey("bb-project-proj_lin");
		if (s?.op !== "project") throw new Error("no project step");
		expect(s.oldSummarizer).toBe("thr_sum");
		expect(s).not.toHaveProperty("summarizer");
	});

	it("files items held, with their links and origin", () => {
		const s = byKey("mig-ibx_failed-item");
		if (s?.op !== "item") throw new Error("no item step");
		expect(s.hold.kind).toBe("failed");
		expect(s.task).toEqual({ old: "tsk_lin8" });
		expect(s.labels[LABEL.failureThread]).toBe("thr_w8");
		expect(s.labels[LABEL.failureRequest]).toBe("req_9");
		expect(s.labels[LABEL.failureSeq]).toBe("12");
		const native = byKey("mig-ibx_approval-item");
		expect(native?.op === "item" && native.labels[LABEL.nativeInteraction]).toBe("int_7");
		const due = byKey("mig-ibx_decision-item");
		expect(due?.op === "item" && due.labels[LABEL.due]).toBeTruthy();
		const main = byKey("mig-ibx_main-item");
		expect(main?.op === "item" && main.projectId).toBeNull();
	});

	it("maps item states: answers, receipts, resolution, dismissal, snooze", () => {
		const ops = (id: string) =>
			steps.filter((s) => s.key.startsWith(`mig-${id}-`)).map((s) => s.key.slice(`mig-${id}-`.length));
		expect(ops("ibx_decision")).toEqual(["item", "snooze"]);
		expect(ops("ibx_secret")).toEqual(["item"]);
		expect(ops("ibx_action")).toEqual(["item", "answer", "unblock"]);
		expect(ops("ibx_review")).toEqual(["item", "answer", "unblock"]);
		expect(ops("ibx_blocked")).toEqual(["item", "answer", "history", "unblock", "close"]);
		expect(ops("ibx_approval")).toEqual(["item", "answer", "history", "unblock", "close"]);
		expect(ops("ibx_question")).toEqual(["item", "answer", "cancel"]);
		expect(ops("ibx_failed")).toEqual(["item", "snooze"]);
		const close = byKey("mig-ibx_blocked-close");
		expect(close?.op === "close" && close.result).toBe("Moved the build to the backup runner");
		const review = byKey("mig-ibx_review-answer");
		expect(review?.op === "reply" && review.labels[LABEL.delivery]).toBe("failed");
		const pick = byKey("mig-ibx_main-answer");
		expect(pick?.op === "reply" && pick.text).toContain('"action":"pick"');
		expect(pick?.op === "reply" && pick.text).toContain('"tookPick":true');
		const snooze = byKey("mig-ibx_failed-snooze");
		expect(snooze?.op === "snooze" && snooze.until).toBe("change");
	});

	it("maps task end states as the ADR says", () => {
		const end = (id: string) =>
			steps.filter(
				(s) => s.key.startsWith(`mig-${id}-`) && ["needs", "block", "close", "fail", "cancel"].includes(s.op),
			);
		// Stored queued, never set, one waiting blocking item: the old views showed it waiting.
		expect(end("tsk_lin1").map((s) => s.op === "needs" && s.needs)).toEqual([[{ old: "ibx_derived" }]]);
		expect(end("tsk_lin2")).toEqual([]);
		const needs = end("tsk_lin3")[0];
		expect(needs?.op === "needs" && needs.needs).toEqual([{ old: "ibx_decision" }]);
		expect(end("tsk_lin5")[0]).toMatchObject({ op: "block", kind: "stuck", reason: "The build cache is corrupt" });
		expect(end("tsk_lin6")[0]).toMatchObject({ op: "block", kind: "review", reason: "PR #42 is ready" });
		expect(end("tsk_lin7")[0]).toMatchObject({ op: "close", result: "Shipped in PR #40" });
		expect(end("tsk_lin8")[0]).toMatchObject({ op: "fail" });
		expect(end("tsk_lin9")[0]).toMatchObject({ op: "cancel", reason: "Not needed after all" });
		const ten = end("tsk_lin10")[0];
		expect(ten?.op === "needs" && ten.needs).toEqual([{ old: "ibx_legacy" }, { old: "ibx_longtitle" }]);
		const har = end("tsk_har1")[0];
		expect(har?.op === "needs" && har.needs).toEqual([{ old: "ibx_har" }]);
	});

	it("keeps the standing orders, prompt and summary", () => {
		expect(byKey("mig-config-orders")).toMatchObject({ op: "orders", text: FIXTURE.config.orchestratorInstructions });
		expect(byKey("mig-tsk_lin2-prompt")).toMatchObject({ op: "reply", text: "Build the receipt view." });
		expect(byKey("mig-tsk_lin7-summary")).toMatchObject({ op: "reply", text: "Shipped the upload flow." });
	});
});
