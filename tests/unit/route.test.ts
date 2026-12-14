import { describe, expect, it } from "vitest";
import { route, wakeText } from "../../server/notify";
import { bbOriginLabels, LABEL } from "../../server/board/vocab";
import { config, event, item, P, projection, registry, reply, T0, task } from "./wire";

const USER = P.user;
const ORCH = `${P.orch}+lin`;
const BOT = `${P.bb}+inbox`;

function world() {
	const reg = registry("proj_lin", "lin", "LIN", { [LABEL.orch]: "thr_orch" });
	const bare = registry("proj_har", "har", "HAR");
	const cfg = config({ [LABEL.main]: "thr_main" });
	const work = task("lin", 7, "waiting", { labels: { [LABEL.link("thr_w1")]: "worker" } });
	const held = task("lin", 8, "blocked", { blocked: { kind: "review", reason: "Look at the PR" } });
	const decision = item(
		"lin",
		{
			kind: "decision",
			options: [
				{ label: "Phone", detail: null },
				{ label: "R2", detail: null },
			],
			pick: 1,
		},
		{ labels: { [LABEL.task]: work.id } },
	);
	work.task!.needs = [decision.id];
	const harItem = item("har", { kind: "question" }, { owner: { principal: P.orch, profile: "har" } });
	const mainItem = item("main", { kind: "question" }, { owner: { principal: P.main, profile: "main" } });
	const native = item(
		"lin",
		{ kind: "approval" },
		{
			owner: { principal: P.bb, profile: "bb" },
			labels: {
				[LABEL.task]: work.id,
				...bbOriginLabels({ is: "native", thread: "thr_w1", interaction: "int_1", form: "approval" }),
			},
		},
	);
	const orphan = item(
		"lin",
		{ kind: "failed" },
		{
			owner: { principal: P.bb, profile: "bb" },
			labels: bbOriginLabels({ is: "failure", thread: "thr_x", request: null, seq: 3 }),
		},
	);
	const woken = item("lin", { kind: "question" }, { labels: { [LABEL.wake]: "thr_other" } });
	const p = projection([reg, bare, cfg, work, held, decision, harItem, mainItem, native, orphan, woken]);
	return { p, work, held, decision, harItem, mainItem, native, orphan, woken };
}

describe("route()", () => {
	const w = world();
	const cases: {
		name: string;
		ev: () => Parameters<typeof route>[0];
		act: string;
		is?: string;
		to?: string;
		intent?: string;
	}[] = [
		{
			name: "an orchestrator's reply on its item",
			ev: () =>
				event(
					"message.posted",
					reply(w.decision, "noted", { by: { actor: ORCH, principal: P.orch, profile: "lin" } }),
					ORCH,
				),
			act: "skip",
		},
		{
			name: "a plugin receipt reply",
			ev: () =>
				event(
					"message.posted",
					reply(w.decision, "receipt", { by: { actor: BOT, principal: P.bb, profile: "inbox" } }),
					BOT,
				),
			act: "skip",
		},
		{ name: "the user's new root", ev: () => event("message.posted", w.work, USER), act: "skip" },
		{
			name: "the user picks an option",
			ev: () => event("message.posted", reply(w.decision, "Use R2.", {}, { action: "pick", option: 1 }), USER),
			act: "wake",
			is: "answer",
			to: "thr_orch",
			intent: "unblock",
		},
		{
			name: "the user asks an agent to do it",
			ev: () => event("message.posted", reply(w.decision, "Do it.", {}, { action: "agent" }), USER),
			act: "wake",
			is: "agent",
			to: "thr_orch",
			intent: "unblock",
		},
		{
			name: "the user dismisses an item",
			ev: () => event("message.posted", reply(w.decision, "Dismissed: not now", {}, { action: "dismiss" }), USER),
			act: "wake",
			is: "dismissed",
			to: "thr_orch",
			intent: "cancel",
		},
		{
			name: "the user writes words on an item",
			ev: () => event("message.posted", reply(w.decision, "What about S3?"), USER),
			act: "wake",
			is: "message",
			to: "thr_orch",
			intent: "none",
		},
		{
			name: "cancel on an item",
			ev: () => event("message.posted", reply(w.decision, "Cancelled", {}, { action: "cancel" }), USER),
			act: "none",
		},
		{
			name: "the user cancels a work task",
			ev: () => event("message.posted", reply(w.work, "Cancelled: wrong idea", {}, { action: "cancel" }), USER),
			act: "wake",
			is: "cancelled",
			to: "thr_orch",
			intent: "cancel",
		},
		{
			name: "the user answers a held work task",
			ev: () => event("message.posted", reply(w.held, "Looks good.", {}, { action: "looks_good" }), USER),
			act: "wake",
			is: "held",
			to: "thr_orch",
			intent: "unblock",
		},
		{
			name: "the user writes on a work task",
			ev: () => event("message.posted", reply(w.work, "Use the new API"), USER),
			act: "wake",
			is: "message",
			to: "thr_orch",
			intent: "none",
		},
		{
			name: "an answer to bb's own item tells the task's owner",
			ev: () => event("message.posted", reply(w.native, "Approved.", {}, { action: "approve" }), USER),
			act: "wake",
			is: "fyi",
			to: "thr_orch",
			intent: "none",
		},
		{
			name: "bb's own item with no task",
			ev: () => event("message.posted", reply(w.orphan, "Retry.", {}, { action: "retry" }), USER),
			act: "none",
		},
		{
			name: "a project without an orchestrator goes to Main",
			ev: () => event("message.posted", reply(w.harItem, "Yes.", {}, { action: "text" }), USER),
			act: "wake",
			is: "answer",
			to: "thr_main",
		},
		{
			name: "Main's item goes to Main",
			ev: () => event("message.posted", reply(w.mainItem, "Yes.", {}, { action: "text" }), USER),
			act: "wake",
			is: "answer",
			to: "thr_main",
		},
		{
			name: "the wake label wins",
			ev: () => event("message.posted", reply(w.woken, "Yes.", {}, { action: "text" }), USER),
			act: "wake",
			is: "answer",
			to: "thr_other",
		},
		{
			name: "a bare unblock by the user",
			ev: () => event("task.unblocked", w.held, USER),
			act: "wake",
			is: "notice",
			to: "thr_orch",
			intent: "none",
		},
		{
			name: "a bare cancel by the user",
			ev: () => event("task.canceled", w.decision, USER, { reason: "stale" }),
			act: "wake",
			is: "notice",
			to: "thr_orch",
		},
		{ name: "an unblock by the orchestrator", ev: () => event("task.unblocked", w.held, ORCH), act: "skip" },
		{ name: "an edit by the user", ev: () => event("message.edited", w.decision, USER), act: "skip" },
		{ name: "a label by the user", ev: () => event("message.labeled", w.decision, USER), act: "skip" },
	];
	for (const c of cases)
		it(c.name, () => {
			const r = route(c.ev(), w.p, T0);
			expect(r.act).toBe(c.act);
			if (r.act === "wake") {
				if (c.is) expect(r.wake.is).toBe(c.is);
				if (c.to) expect(r.wake.to).toBe(c.to);
				if (c.intent) expect(r.intent.to).toBe(c.intent);
				const text = wakeText(r.wake);
				expect(text.startsWith("[bb-tasks]")).toBe(true);
				expect(text.length).toBeLessThan(8000);
			}
		});

	it("a dismissal names the tasks that waited on the item", () => {
		const r = route(
			event("message.posted", reply(w.decision, "Dismissed: not now", {}, { action: "dismiss" }), USER),
			w.p,
			T0,
		);
		expect(r.act === "wake" && r.wake.is === "dismissed" && r.wake.waiting.map((t) => t.id)).toEqual([w.work.id]);
		expect(r.act === "wake" && r.intent.to === "cancel" && r.intent.reason).toBe("not now");
	});

	it("the answer text names the task key, the item and the reply", () => {
		const ans = reply(w.decision, "Use R2.", {}, { action: "pick", option: 1 });
		const r = route(event("message.posted", ans, USER), w.p, T0);
		if (r.act !== "wake") throw new Error("expected a wake");
		const text = wakeText(r.wake);
		expect(text).toContain("LIN-7");
		expect(text).toContain(`#${w.decision.id}`);
		expect(text).toContain(ans.id);
		expect(text).toContain("complete_task");
	});
});
