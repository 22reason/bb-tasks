import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentConfig, reportOf } from "../../server/agents";
import { LABEL } from "../../server/board/vocab";
import { config, projection, registry, task } from "./wire";

const lin = registry("proj_lin", "lin", "LIN", { [LABEL.orch]: "thr_orch" });
const work = task("lin", 1, "claimed", {
	labels: {
		[LABEL.link("thr_worker")]: "worker",
		[LABEL.link("thr_child")]: "worker",
		[LABEL.link("thr_owner")]: "owner",
		[LABEL.link("thr_owned_child")]: "owner",
	},
});
const p = projection([config({ [LABEL.main]: "thr_main" }), lin, work]);
const at = (id: string, parentThreadId: string | null = null) => ({ id, parentThreadId });

describe("where a thread reports", () => {
	it("a worker's child reports to its parent, never the orchestrator", () => {
		// Linked to the task by label, and unlinked (bb linked it by title only, or not at all).
		for (const id of ["thr_child", "thr_unlinked_child"]) {
			expect(reportOf(p, at(id, "thr_worker"))).toEqual({ to: "parent", thread: "thr_worker" });
			const c = agentConfig(p, true, at(id, "thr_worker"));
			expect(c.instructions).toContain('"thr_worker"');
			expect(c.instructions).not.toContain("thr_orch");
			expect(c.instructions).not.toMatch(/orchestrator/i);
			expect(c.skills).toEqual([]);
			expect(c.tools).toEqual([]);
		}
	});

	it("a worker spawned by the orchestrator reports to its parent", () => {
		expect(reportOf(p, at("thr_worker", "thr_orch"))).toEqual({ to: "parent", thread: "thr_orch" });
	});

	it("an owner with a parent reports to the parent only", () => {
		expect(reportOf(p, at("thr_owned_child", "thr_worker"))).toEqual({ to: "parent", thread: "thr_worker" });
		expect(agentConfig(p, true, at("thr_owned_child", "thr_worker")).instructions).not.toContain("thr_orch");
	});

	it("the owner without a parent reports to the task's orchestrator", () => {
		expect(reportOf(p, at("thr_owner"))).toEqual({ to: "orchestrator", thread: "thr_orch", task: "LIN-1" });
		const c = agentConfig(p, true, at("thr_owner"));
		expect(c.instructions).toContain('"thr_orch"');
		expect(c.instructions).toContain("LIN-1");
		expect(c.skills).toEqual([]);
	});

	it("a worker with no parent, and threads outside bb Tasks' work, get nothing", () => {
		expect(agentConfig(p, true, at("thr_worker"))).toEqual({ tools: [], skills: [] });
		expect(agentConfig(p, true, at("thr_random"))).toEqual({ tools: [], skills: [] });
		expect(agentConfig(p, true, at("thr_random", "thr_other"))).toEqual({ tools: [], skills: [] });
	});

	it("Main and orchestrators keep their instructions, parent or not", () => {
		for (const parent of [null, "thr_x"]) {
			const main = agentConfig(p, true, at("thr_main", parent));
			expect(main.instructions).toMatch(/^You are Main/);
			expect(main.skills).toEqual(["bb-board"]);
			const orch = agentConfig(p, true, at("thr_orch", parent));
			expect(orch.instructions).toMatch(/^You are the orchestrator/);
			expect(orch.skills).toEqual(["bb-board"]);
		}
		expect(reportOf(p, at("thr_main"))).toBeNull();
		expect(reportOf(p, at("thr_orch", "thr_main"))).toBeNull();
	});

	it("Main's children outside task work, and forks, get no rule", () => {
		// Main spawns helpers and new orchestrators: none of them is a task's worker or owner.
		for (const id of ["thr_helper", "thr_new_orch"]) {
			expect(reportOf(p, at(id, "thr_main"))).toBeNull();
			expect(agentConfig(p, true, at(id, "thr_main"))).toEqual({ tools: [], skills: [] });
		}
		// A side chat forked from a worker, or from a worker's child, is the user's own conversation.
		const fork = (id: string, parent: string | null, source: string) => ({
			id,
			parentThreadId: parent,
			sourceThreadId: source,
		});
		expect(agentConfig(p, true, fork("thr_side", "thr_worker", "thr_worker"))).toEqual({ tools: [], skills: [] });
		expect(agentConfig(p, true, fork("thr_side2", null, "thr_owner"))).toEqual({ tools: [], skills: [] });
		// A worker's own child still reports to it.
		expect(reportOf(p, at("thr_helper", "thr_worker"))).toEqual({ to: "parent", thread: "thr_worker" });
	});

	it("says nothing when the plugin is off or has no board", () => {
		expect(agentConfig(p, false, at("thr_child", "thr_worker"))).toEqual({ tools: [], skills: [] });
		expect(agentConfig(null, true, at("thr_main"))).toEqual({ tools: [], skills: [] });
	});
});

describe("a key in the work", () => {
	const skill = readFileSync(join(import.meta.dirname, "../../skills/bb-board/SKILL.md"), "utf8");
	const orch = agentConfig(p, true, at("thr_orch")).instructions ?? "";
	it("is looked up only with the project's own prefix", () => {
		expect(skill).toMatch(/Check the prefix first/);
		expect(skill).toMatch(/A key with another prefix .* never look its number up in yours/);
		expect(orch).toMatch(/A key with another prefix is another project's task: don't look its number up/);
	});
	it("on a finished task, reopens a failed one and asks Main about the rest, never files anew", () => {
		expect(skill).toMatch(/`failed`, reopen it/);
		expect(skill).toMatch(/`completed` or `canceled`, tell Main/);
		expect(orch).toMatch(/If the task is failed, reopen it; if it is completed or canceled, tell Main and wait/);
	});
});

describe("vb", () => {
	// The version open-board's conformance runs (its package.json pins @vercel/board).
	const PINNED = "@vercel/board@0.53.0";
	const mentions = (text: string) => text.match(/@vercel\/board[@\w.-]*/g) ?? [];
	it("is pinned everywhere agents read it", () => {
		const skill = readFileSync(join(import.meta.dirname, "../../skills/bb-board/SKILL.md"), "utf8");
		const texts = [
			skill,
			agentConfig(p, true, at("thr_main")).instructions ?? "",
			agentConfig(p, true, at("thr_orch")).instructions ?? "",
		];
		for (const t of texts) {
			expect(mentions(t).length).toBeGreaterThan(0);
			expect(new Set(mentions(t))).toEqual(new Set([PINNED]));
		}
	});
});
