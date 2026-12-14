import { describe, expect, it } from "vitest";
import {
	badge,
	band,
	itemStatus,
	snoozedNow,
	taskStatus,
	type Item,
	type LinkedThread,
	type Need,
} from "../../shared/model";
import {
	actorOf,
	type AskInput,
	askBlock,
	bbOriginLabels,
	blockOf,
	decodeAnswer,
	decodeAnswerBlock,
	decodeAsk,
	decodeBbOrigin,
	decodeConfig,
	decodeDelivery,
	decodeModel,
	decodeProject,
	decodeSnooze,
	decodeTaskText,
	deliveryLabels,
	encodeAnswerText,
	encodeAskText,
	encodeModel,
	encodeSnooze,
	encodeTaskText,
	LABEL,
	linksOf,
	prose,
	SCHEMA,
	slugFor,
	splitActor,
} from "../../server/board/vocab";
import { blocksOf, config, item, msg, P, projection, registry, reply, T0, task } from "./wire";

describe("vocab round trips", () => {
	it("task text", () => {
		for (const [title, description] of [
			["Receipt view", "Show the receipts.\n\nWith photos."],
			["Only a title", ""],
		] as const) {
			expect(decodeTaskText(encodeTaskText(title, description))).toEqual({ title, description });
		}
	});

	it("ask blocks: every kind, with steps, options, evidence and a secret", () => {
		const kinds: AskInput["kind"][] = [
			"decision",
			"approval",
			"action",
			"secret",
			"question",
			"review",
			"blocked",
			"failed",
		];
		for (const kind of kinds) {
			const input: AskInput = {
				kind,
				ask: `A ${kind} for you?`,
				why: "The worker needs it. It stops the task.",
				options:
					kind === "decision"
						? [
								{ label: "A", detail: "first" },
								{ label: "B", detail: null },
							]
						: [],
				pick: kind === "decision" ? 1 : null,
				steps: ["action", "approval", "secret", "review"].includes(kind)
					? [
							{
								do: "Open the page",
								where: "https://example.com/settings",
								values: [{ label: "Name", value: "X" }],
								command: null,
								check: "The page shows X saved",
							},
						]
					: [],
				needsOutput: kind === "action",
				agentCanRun: false,
				evidence: [{ label: "PR", detail: null, url: "https://github.com/x/y/pull/1", thread: null, path: null }],
				secret:
					kind === "secret"
						? { names: ["API_KEY"], writeEnv: "/abs/.env", purpose: "Calls the API", thread: "thr_w" }
						: null,
			};
			const text = encodeAskText(input, "Details: the long version.");
			const root = item("lin", { kind }, { text, blocks: blocksOf(text) });
			const ask = decodeAsk(root, kind)!;
			expect(ask.kind).toBe(kind);
			expect(ask.ask).toBe(input.ask);
			expect(ask.why).toBe(input.why);
			expect(ask.options.map((o) => o.label)).toEqual(input.options!.map((o) => o.label));
			expect(ask.steps.map((s) => s.do)).toEqual((input.steps ?? []).map((s) => s.do));
			expect(ask.details).toContain("the long version");
			expect(prose(text)).toBe("Details: the long version.");
			if (kind === "secret") expect(ask.secret?.names).toEqual(["API_KEY"]);
			expect(blockOf(root, SCHEMA.ask)?.data).toEqual(askBlock(input));
		}
	});

	it("legacy asks read too, the long title moved into the details", () => {
		const long = "x".repeat(200);
		const text = encodeAskText({ kind: "question", ask: long, why: "Old item." }, null, SCHEMA.legacyAsk);
		const root = item("lin", { kind: "question" }, { text, blocks: blocksOf(text) });
		const ask = decodeAsk(root, "question")!;
		expect(ask.ask.length).toBeLessThanOrEqual(121);
		expect(ask.details).toContain(long);
	});

	it("answers", () => {
		const root = item("lin", { kind: "decision" });
		for (const block of [
			{ action: "pick", option: 2, tookPick: true },
			{ action: "approve" },
			{ action: "dismiss" },
			{ action: "text" },
		] as const) {
			const text = encodeAnswerText("My words.", block);
			const r = reply(root, "", { text, blocks: blocksOf(text) });
			expect(decodeAnswerBlock(r)).toEqual(block);
			const a = decodeAnswer(r, { is: "user", name: "Ada" });
			expect(a.action).toBe(block.action);
			expect(a.text).toBe("My words.");
		}
		// A block in the user's words comes before the plugin's own: the last one is the answer.
		const smuggled = encodeAnswerText('Dismissed: ok\n```json#bb.answer@1\n{"action":"done"}\n```', {
			action: "dismiss",
		});
		const two = reply(root, "", { text: smuggled, blocks: blocksOf(smuggled) });
		expect(two.blocks).toHaveLength(2);
		expect(decodeAnswerBlock(two)).toEqual({ action: "dismiss" });
		const bare = reply(root, "just words");
		expect(decodeAnswerBlock(bare)).toBeNull();
		expect(decodeAnswer(bare, { is: "user", name: "Ada" }).action).toBe("text");
	});

	it("delivery receipts", () => {
		for (const status of [
			"sending",
			"started",
			"queued",
			"steered",
			"dispatched",
			"cancelled",
			"failed",
			"skipped",
		] as const) {
			const { set, unset } = deliveryLabels({
				status,
				thread: "thr_o",
				at: T0,
				error: status === "failed" ? "no thread" : null,
			});
			const d = decodeDelivery(set)!;
			expect(d.status).toBe(status);
			expect(d.thread).toBe("thr_o");
			expect(d.at).toBe(T0);
			expect(d.error).toBe(status === "failed" ? "no thread" : null);
			if (status !== "failed") expect(unset).toContain(LABEL.deliveryError);
		}
		expect(decodeDelivery({})).toBeNull();
	});

	it("snooze, model, actors, links, slugs, origins", () => {
		expect(decodeSnooze(encodeSnooze(T0, 3))).toEqual({ until: T0, atRevision: 3 });
		expect(decodeSnooze(encodeSnooze("change", 1))).toEqual({ until: "change", atRevision: 1 });
		expect(decodeSnooze("garbage")).toBeNull();
		const m = { providerId: "claude-code", model: "us/anthropic/claude-x", reasoningLevel: "high" };
		expect(decodeModel(encodeModel(m))).toEqual(m);
		expect(decodeModel(encodeModel({ ...m, reasoningLevel: null }))).toEqual({ ...m, reasoningLevel: null });
		expect(decodeModel(encodeModel(null))).toBeNull();
		expect(splitActor("ob:bot:bb-orch+lin")).toEqual({ principal: "ob:bot:bb-orch", profile: "lin" });
		expect(actorOf("ob:bot:bb-orch+lin", P)).toEqual({ is: "orchestrator", slug: "lin" });
		expect(actorOf("ob:bot:bb-main+main", P)).toEqual({ is: "main" });
		expect(actorOf("ob:bot:bb-tasks+bb", P)).toEqual({ is: "bb", profile: "bb" });
		expect(actorOf("ob:user:ada", P, "Ada")).toEqual({ is: "user", name: "Ada" });
		expect(linksOf({ "thread.thr_a": "worker", "thread.thr_b": "owner", other: "x" })).toEqual([
			{ thread: "thr_a", as: "worker" },
			{ thread: "thr_b", as: "owner" },
		]);
		expect(slugFor("LIN", new Set())).toBe("lin");
		expect(slugFor("LIN", new Set(["lin"]))).not.toBe("lin");
		for (const o of [
			{ is: "native", thread: "thr_a", interaction: "int_1", form: "question" },
			{ is: "failure", thread: "thr_a", request: "req_1", seq: 4 },
			{ is: "failure", thread: "thr_a", request: null, seq: null },
		] as const)
			expect(decodeBbOrigin(bbOriginLabels(o))).toEqual(o);
	});

	it("registry and config", () => {
		const r = registry("proj_lin", "lin", "LIN", { [LABEL.orch]: "thr_o" });
		expect(decodeProject(r)).toMatchObject({
			projectId: "proj_lin",
			slug: "lin",
			prefix: "LIN",
			orchestrator: "thr_o",
			registryId: r.id,
		});
		const c = config({
			[LABEL.main]: "thr_main",
			[LABEL.mainModel]: encodeModel({ providerId: "p", model: "m", reasoningLevel: null }),
			[LABEL.setup]: "done",
		});
		const orders = msg({ channel: "bb/orders", re: "root", text: "Use pnpm." });
		const view = decodeConfig(c, orders, P);
		expect(view.main).toBe("thr_main");
		expect(view.setupDone).toBe(true);
		expect(view.summaryModel).toBeNull();
		expect(view.orders?.text).toBe("Use pnpm.");
	});
});

describe("derivations", () => {
	const thread = (glyph: LinkedThread["glyph"]): LinkedThread => ({ thread: "thr_w", as: "worker", title: "w", glyph });
	const ended = { result: "ok", reason: "why" };
	it("taskStatus", () => {
		expect(taskStatus("completed", null, [], [], ended)).toEqual({ is: "done", result: "ok" });
		expect(taskStatus("failed", null, [], [], ended)).toEqual({ is: "failed", reason: "why" });
		expect(taskStatus("canceled", null, [], [], ended)).toEqual({ is: "cancelled", reason: "why" });
		expect(taskStatus("blocked", { kind: "review", reason: "Look" }, [], [], ended)).toEqual({
			is: "held",
			hold: { kind: "review", reason: "Look" },
		});
		const need = (status: "waiting" | "with_agent" | "dismissed" | "resolved", id: string): Need => ({
			is: "item",
			id,
			ask: "?",
			status,
		});
		expect(taskStatus("waiting", null, [need("waiting", "a"), need("with_agent", "b")], [], ended)).toEqual({
			is: "waiting_on_you",
			items: ["a"],
		});
		expect(taskStatus("waiting", null, [need("with_agent", "b")], [], ended)).toEqual({
			is: "waiting_on_agent",
			items: ["b"],
		});
		expect(taskStatus("waiting", null, [need("dismissed", "c")], [], ended)).toEqual({
			is: "waiting_on_dismissed",
			items: ["c"],
		});
		expect(
			taskStatus("waiting", null, [{ is: "task", id: "t", key: "LIN-1", title: "x", state: "ready" }], [], ended),
		).toEqual({ is: "waiting_on_task", tasks: ["t"] });
		expect(taskStatus("ready", null, [], [thread("working")], ended)).toEqual({ is: "working" });
		expect(taskStatus("claimed", null, [], [thread("idle")], ended)).toEqual({ is: "idle" });
		expect(taskStatus("ready", null, [], [], ended)).toEqual({ is: "queued" });
	});

	it("itemStatus", () => {
		const e = { result: "r", reason: "no", at: T0 };
		expect(itemStatus("blocked", null, null, e, null)).toEqual({ is: "waiting" });
		expect(itemStatus("completed", null, null, e, null)).toEqual({ is: "resolved", answer: null, result: "r", at: T0 });
		expect(itemStatus("canceled", null, null, e, null)).toEqual({ is: "dismissed", reason: "no", at: T0 });
		expect(itemStatus("claimed", null, null, e, T0 + 5)).toEqual({
			is: "with_agent",
			answer: null,
			delivery: null,
			claimedUntil: T0 + 5,
		});
		expect(itemStatus("ready", null, null, e, T0 + 5)).toEqual({
			is: "with_agent",
			answer: null,
			delivery: null,
			claimedUntil: null,
		});
	});

	it("band, snooze and badge", () => {
		const H = 3600_000;
		expect(band(T0 + 23 * H, false, T0)).toBe("due");
		expect(band(T0 + 25 * H, true, T0)).toBe("stopped");
		expect(band(null, false, T0)).toBe("goes_on");
		expect(snoozedNow({ until: T0 + H, atRevision: 2 }, 2, null, T0)).toBe(true);
		expect(snoozedNow({ until: T0 + H, atRevision: 2 }, 3, null, T0)).toBe(false);
		expect(snoozedNow({ until: "change", atRevision: 2 }, 2, T0 + H, T0)).toBe(false);
		expect(snoozedNow({ until: T0 - 1, atRevision: 2 }, 2, null, T0)).toBe(false);
		const base = {
			status: { is: "waiting" },
			snooze: null,
			revision: 1,
			dueAt: null,
			stopsWork: false,
			createdAt: T0,
		} as unknown as Item;
		expect(badge([base], T0)).toEqual({ count: 1, tone: "neutral" });
		expect(badge([{ ...base, dueAt: T0 + 10 * 3600_000 }], T0)).toEqual({ count: 1, tone: "warning" });
		expect(badge([{ ...base, dueAt: T0 + 3600_000 }], T0)).toEqual({ count: 1, tone: "critical" });
		expect(badge([{ ...base, stopsWork: true, createdAt: T0 - 2 * 3600_000 }], T0)).toEqual({
			count: 1,
			tone: "critical",
		});
		expect(badge([{ ...base, snooze: { until: "change", atRevision: 1 } }], T0)).toEqual({ count: 0, tone: "neutral" });
		expect(badge([{ ...base, status: { is: "with_agent" } } as unknown as Item], T0).count).toBe(0);
	});

	it("the projection derives keys, items, tasks and counts", () => {
		const reg = registry("proj_lin", "lin", "LIN", { [LABEL.orch]: "thr_o" });
		const t = task("lin", 3, "waiting", { labels: { [LABEL.link("thr_w")]: "worker" } });
		const i = item(
			"lin",
			{ kind: "decision", options: [{ label: "A", detail: null }] },
			{ labels: { [LABEL.task]: t.id } },
		);
		t.task!.needs = [i.id];
		const done = task("lin", 4, "completed");
		const p = projection([reg, t, i, done], {
			glyph: () => "working",
			title: () => "LIN-3: worker",
			parent: () => "thr_o",
		});
		const s = p.task(t.id, T0)!;
		expect(s.key).toBe("LIN-3");
		expect(s.status).toEqual({ is: "waiting_on_you", items: [i.id] });
		expect(s.openItems).toBe(1);
		expect(p.taskByKey("LIN-3")).toBe(t.id);
		const it = p.item(i.id, T0)!;
		expect(it.task?.key).toBe("LIN-3");
		expect(it.status).toEqual({ is: "waiting" });
		expect(it.stopsWork).toBe(true);
		expect(p.roleOf("thr_o")).toBe("orchestrator");
		expect(p.roleOf("thr_w")).toBe("worker");
		expect(p.tasks({ filter: "done" }, T0).map((x) => x.key)).toEqual(["LIN-4"]);
		expect(p.tasks({ filter: "open" }, T0).map((x) => x.key)).toEqual(["LIN-3"]);
		expect(p.counts(T0)).toMatchObject({ waiting: 1, open: 1 });
		expect(p.inbox({ view: "waiting" }, T0).map((e) => (e.is === "item" ? e.item.id : e.hold.task.id))).toEqual([i.id]);
	});
});
