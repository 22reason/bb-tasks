// Migration from the old plugin's SQLite store (ADR 0001). A pure plan over a copy of the old
// database, applied with deterministic idempotency ids (mig-<old id>-<step>), each record
// written as the identity that would have written it, original times in mig.at labels. Tasks go
// in per project in key order, so OB's board.number equals the old number; a gap gets a
// cancelled placeholder. reconcile() compares count by count and field by field. Nothing here
// writes the old database: it is opened read-only.
//
//   old                      OB                                                 as
//   config                   labels on the bb/config root                       the user
//   standing orders          a reply in bb/orders                               the user
//   projects                 roots in bb/projects: prefix, color, orch, summ.   bb-tasks+bb
//   tasks, in key order      tasks in tasks/<slug>, links as thread.* labels    bb-orch+<slug> (Main's: bb-main+main)
//   prompt                   a reply labeled prompt                             the task's owner
//   outcomes                 replies labeled outcome and thread                 owner; summarizer's as bb-tasks+summary
//   summary                  the reply labeled summary                          bb-tasks+summary
//   task messages            the user's replies, with their receipts            the user
//   inbox items              held tasks in inbox/<slug> (inbox/main without a   the filer; bb's own as bb-tasks+bb
//                            project), bb.ask@1 after the mechanical fit, else
//                            bb.legacy-ask@1
//   answers                  the user's reply with bb.answer and its receipt    the user
//   item states              answered: unblock; resolved: unblock, claim,       the user, then the owner
//                            complete; dismissed: cancel
//   task states              needs: set needs; review, stuck: hold; done:       the owner
//                            claim, complete; failed: claim, fail; cancelled:
//                            cancel; queued, working: ready
//   snooze                   the snooze label                                   the user

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ModelChoice } from "../shared/model";
import { splitBody } from "../shared/steps";
import { claimToken, defaultPrefix } from "./board/board";
import { type Identity, isObError, type ObClient } from "./board/client";
import { check } from "./board/schema-check";
import {
	type AnswerBlock,
	type AskInput,
	askBlock,
	bbOriginLabels,
	blockOf,
	CHANNEL,
	decodeAnswerBlock,
	decodeDelivery,
	decodeModel,
	decodeSnooze,
	decodeTaskText,
	deliveryLabels,
	encodeAnswerText,
	encodeModel,
	encodeSnooze,
	encodeTaskText,
	fence,
	ID,
	LABEL,
	linksOf,
	numberOf,
	oneLine,
	projectLabels,
	prose,
	SCHEMA,
	slugFor,
	type WireMessage,
	type WireSummary,
} from "./board/vocab";
import askSchema from "../schemas/bb.ask@1.json";
import { ENFORCED, NUMBERING, registerSchemas, rulesOn } from "./setup";

// ---- the old store, read-only ----------------------------------------------------------------

type Model = { providerId: string; model: string; reasoningLevel: string | null } | null;
export type LConfig = {
	mainThreadId: string | null;
	mainModel: Model;
	orchestratorInstructions: string;
	summarizerModel: Model;
	setupDone: boolean;
};
export type LProject = {
	projectId: string;
	name: string;
	keyPrefix: string;
	color: string;
	orchestratorThreadId: string | null;
	summarizerThreadId: string | null;
	nextTaskNumber: number;
};
export type LTask = {
	id: string;
	key: string;
	projectId: string;
	title: string;
	description: string;
	state: "queued" | "working" | "needs" | "stuck" | "failed" | "review" | "done" | "cancelled";
	stateReason: string | null;
	/** Null while the orchestrator never set the state: the old views derived it from waiting items. */
	stateSetAt?: number | null;
	orchestratorThreadId: string;
	prompt: { text: string; threadId: string | null; seq: number | null; at: number } | null;
	summary: { text: string; at: number; writtenAt?: number | null; status: string; error: string | null } | null;
	createdAt: number;
	updatedAt: number;
	doneAt: number | null;
};
export type LLink = { threadId: string; taskId: string; kind?: "worker" | "owner"; startedAt: number };
export type LOutcome = {
	id: string;
	taskId: string;
	threadId: string | null;
	at: number;
	kind: string;
	text: string;
	source: "orchestrator" | "summarizer" | "plugin";
};
export type LStep = {
	do: string;
	where: string;
	values?: { label: string; value: string }[];
	command?: string;
	check: string;
};
export type LItem = {
	id: string;
	projectId: string | null;
	taskId: string | null;
	kind: string;
	ask: string;
	why: string;
	options: { label: string; detail: string | null }[];
	pickIndex: number | null;
	blocksWork: boolean;
	dueAt: number | null;
	evidence: {
		label: string;
		detail: string | null;
		url: string | null;
		threadId: string | null;
		path: string | null;
	}[];
	steps?: LStep[];
	details?: string | null;
	needsOutput?: boolean;
	agentCanRun?: boolean;
	secret: { names: string[]; writeEnv: string | null; purpose: string | null; threadId: string | null } | null;
	native: { threadId: string; interactionId: string } | null;
	state: "waiting" | "sending" | "answered" | "resolved" | "dismissed";
	answer: { text: string; optionIndex: number | null; tookPick: boolean; at: number } | null;
	delivery: { status: string; at: number; error: string | null } | null;
	next: { at: number; text: string; tone: string }[];
	snooze?: { at: number; until: number | null } | null;
	source: "tool" | "cli" | "native" | "auto";
	createdAt: number;
	updatedAt: number;
	orchestratorThreadId: string | null;
	sourceThreadId: string | null;
	filedByThreadId?: string | null;
	failedRequestId: string | null;
	failureSeq?: number | null;
};
export type LMessage = { id: string; taskId: string; at: number; text: string; delivery: string; error: string | null };

export type Legacy = {
	config: LConfig | null;
	projects: LProject[];
	tasks: LTask[];
	links: LLink[];
	outcomes: LOutcome[];
	items: LItem[];
	messages: LMessage[];
};

/** Opens the copy read-only (node:sqlite) and parses each table's JSON rows. */
export async function readLegacy(path: string): Promise<Legacy> {
	const { DatabaseSync } = (await import("node:sqlite")) as typeof import("node:sqlite");
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const rows = (table: string) => {
			const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
			if (!exists) return [] as unknown[];
			return (db.prepare(`SELECT data FROM ${table}`).all() as { data: string }[]).map(
				(r) => JSON.parse(r.data) as unknown,
			);
		};
		const config = (rows("config")[0] as LConfig | undefined) ?? null;
		return {
			config,
			projects: rows("projects") as LProject[],
			tasks: rows("tasks") as LTask[],
			links: rows("task_threads") as LLink[],
			outcomes: rows("outcomes") as LOutcome[],
			items: rows("inbox_items") as LItem[],
			messages: rows("task_messages") as LMessage[],
		};
	} finally {
		db.close();
	}
}

// ---- the plan (pure) ---------------------------------------------------------------------------

export type Role = "user" | "main" | "orch" | "bot";
export type Who = { role: Role; profile: string | null };
export type Ref = { old: string };

export type Step = { key: string } & (
	| { op: "config"; set: Record<string, string> }
	| { op: "orders"; text: string; at: number }
	| {
			op: "project";
			projectId: string;
			name: string;
			prefix: string;
			color: string;
			orch: string | null;
			/** The old plugin's summarizer thread: history only, so the two plugins never share one. */
			oldSummarizer: string | null;
	  }
	| {
			op: "task";
			old: string;
			projectId: string;
			number: number;
			who: Who;
			text: string;
			labels: Record<string, string>;
	  }
	| { op: "placeholder"; projectId: string; number: number; who: Who }
	| { op: "reply"; re: Ref; who: Who; text: string; labels: Record<string, string>; summaryOf?: string }
	| {
			op: "item";
			old: string;
			projectId: string | null;
			who: Who;
			text: string;
			labels: Record<string, string>;
			task: Ref | null;
			hold: { kind: string; reason: string };
	  }
	| { op: "unblock"; ref: Ref; who: Who }
	| { op: "close"; ref: Ref; who: Who; result: string }
	| { op: "fail"; ref: Ref; who: Who; reason: string }
	| { op: "cancel"; ref: Ref; who: Who; reason: string }
	| { op: "block"; ref: Ref; who: Who; kind: string; reason: string }
	| { op: "needs"; ref: Ref; who: Who; needs: Ref[] }
	| { op: "snooze"; ref: Ref; until: number | "change" }
);

const iso = (ms: number) => new Date(ms).toISOString();
const USER: Who = { role: "user", profile: null };
const BB: Who = { role: "bot", profile: "bb" };
const SUMMARY: Who = { role: "bot", profile: "summary" };
const MAIN: Who = { role: "main", profile: "main" };
const orch = (slug: string): Who => ({ role: "orch", profile: slug });

export const numberOfKey = (key: string): number | null => {
	const m = /-(\d+)$/.exec(key);
	return m ? Number(m[1]) : null;
};

/** The old item as a bb.ask block. */
function askOf(i: LItem): AskInput {
	return {
		kind: i.kind as AskInput["kind"],
		ask: i.ask,
		why: i.why,
		options: i.options.map((o) => ({ label: o.label, detail: o.detail })),
		pick: i.pickIndex,
		steps: (i.steps ?? []).map((s) => ({
			do: s.do,
			where: s.where,
			values: s.values,
			command: s.command ?? null,
			check: s.check,
		})),
		needsOutput: i.needsOutput,
		agentCanRun: i.agentCanRun,
		evidence: i.evidence.map((e) => ({
			label: e.label,
			detail: e.detail,
			url: e.url,
			thread: e.threadId,
			path: e.path,
		})),
		secret: i.secret
			? { names: i.secret.names, writeEnv: i.secret.writeEnv, purpose: i.secret.purpose, thread: i.secret.threadId }
			: null,
	};
}

/**
 * The mechanical fit, then the schema: a title over 120 characters or over one line moves into
 * the details, and the body keeps its first sentences (splitBody), the rest going to the top
 * of the details. What still breaks today's limits imports under bb.legacy-ask@1, whole.
 */
export function fitItem(i: LItem): { schema: typeof SCHEMA.ask | typeof SCHEMA.legacyAsk; text: string; ask: string } {
	const raw = askOf(i);
	let ask = raw.ask.trim();
	let details = i.details?.trim() || null;
	if (ask.length > 120 || ask.includes("\n")) {
		details = [ask, details].filter(Boolean).join("\n\n");
		const first = ask.split("\n")[0]!.trim();
		const sentence = /^(.{1,118}?[.?!])(\s|$)/.exec(first)?.[1];
		ask = sentence ?? `${first.slice(0, 117).trimEnd()}…`;
	}
	const split = splitBody(raw.why, details);
	const fitted: AskInput = { ...raw, ask, why: split.why };
	const block = askBlock(fitted);
	if (check(askSchema.schema as Record<string, unknown>, block) === null) {
		const body = fence(SCHEMA.ask, block);
		return { schema: SCHEMA.ask, text: split.details ? `${body}\n\n${split.details}` : body, ask };
	}
	const legacy: Record<string, unknown> = { ...askBlock(raw), source: i.source };
	const body = fence(SCHEMA.legacyAsk, legacy);
	const d = i.details?.trim();
	return { schema: SCHEMA.legacyAsk, text: d ? `${body}\n\n${d}` : body, ask: raw.ask };
}

function answerBlockOf(i: LItem): AnswerBlock {
	if (i.state === "dismissed") return { action: "dismiss" };
	const a = i.answer!;
	if (a.optionIndex !== null && a.optionIndex !== undefined)
		return { action: "pick", option: a.optionIndex, ...(a.tookPick ? { tookPick: true } : {}) };
	const t = a.text.trim();
	if (i.kind === "approval" && /^(approved?|allow(ed)?)\b/i.test(t)) return { action: "approve" };
	if (i.kind === "approval" && /^den(y|ied)\b/i.test(t)) return { action: "deny" };
	if (i.kind === "review" && /^looks good\b/i.test(t)) return { action: "looks_good" };
	if (i.kind === "failed" && /^retry\b/i.test(t)) return { action: "retry" };
	if (/^done\b/i.test(t)) return { action: "done" };
	return { action: "text" };
}

const RECEIPT: Record<string, "started" | "queued" | "steered" | "failed" | "skipped"> = {
	started: "started",
	queued: "queued",
	steered: "steered",
	failed: "failed",
	sending: "failed",
	native: "skipped",
};

export type Plan = {
	steps: Step[];
	fit: { ask: number; legacy: number };
	problems: string[];
	/** Keys of the tasks that wait on items by the old views' derivation, not by their stored state. */
	derived: string[];
};

/**
 * The items a task waits on, as the old views showed it: stored "needs", or a queued or working
 * task whose state was never set and that has waiting items. Blocking items first, else every
 * waiting one.
 */
export function waitsOn(t: LTask, items: LItem[]): { items: LItem[]; derived: boolean } {
	const waiting = items.filter((i) => i.taskId === t.id && i.state === "waiting");
	const derived = t.state !== "needs" && !t.stateSetAt && (t.state === "queued" || t.state === "working");
	if (t.state !== "needs" && !(derived && waiting.length)) return { items: [], derived: false };
	const blocking = waiting.filter((i) => i.blocksWork);
	return { items: blocking.length ? blocking : waiting, derived };
}

/** Legacy rows -> ordered steps. Pure: the same rows give the same steps. */
export function plan(legacy: Legacy): Plan {
	const steps: Step[] = [];
	const problems: string[] = [];
	const config = legacy.config;
	const main = config?.mainThreadId ?? null;
	const mig = (oldId: string, step: string) => ID.mig(oldId, step);

	// registry first
	if (config) {
		const set: Record<string, string> = {
			[LABEL.mainModel]: encodeModel(config.mainModel),
			[LABEL.summaryModel]: encodeModel(config.summarizerModel),
		};
		if (main) set[LABEL.main] = main;
		if (config.setupDone) set[LABEL.setup] = "done";
		steps.push({ key: mig("config", "labels"), op: "config", set });
		if (config.orchestratorInstructions.trim())
			steps.push({ key: mig("config", "orders"), op: "orders", text: config.orchestratorInstructions, at: 0 });
	}
	const projects = [...legacy.projects].sort((a, b) => a.keyPrefix.localeCompare(b.keyPrefix));
	for (const p of projects)
		steps.push({
			key: ID.project(p.projectId),
			op: "project",
			projectId: p.projectId,
			name: p.name,
			prefix: p.keyPrefix,
			color: /^#[0-9a-f]{6}$/i.test(p.color) ? p.color.toLowerCase() : "#6b7280",
			orch: p.orchestratorThreadId,
			oldSummarizer: p.summarizerThreadId,
		});
	const projectOf = new Map(projects.map((p) => [p.projectId, p]));
	const ownerOf = (thread: string | null | undefined, projectId: string | null): Who => {
		if (!projectId || !projectOf.has(projectId)) return MAIN;
		if (thread && thread === main) return MAIN;
		return orch(slugHint(projectOf.get(projectId)!));
	};
	// Slugs are fixed at apply time (an existing root keeps its own); the plan names the hint.
	function slugHint(p: LProject) {
		return `@${p.projectId}`;
	}

	const tasks = [...legacy.tasks];
	const taskById = new Map(tasks.map((t) => [t.id, t]));
	const linksOf_ = new Map<string, LLink[]>();
	for (const l of legacy.links) linksOf_.set(l.taskId, [...(linksOf_.get(l.taskId) ?? []), l]);

	// tasks, per project in key order, gaps filled
	for (const p of projects) {
		const mine = tasks
			.filter((t) => t.projectId === p.projectId)
			.map((t) => ({ t, n: numberOfKey(t.key) }))
			.filter((x): x is { t: LTask; n: number } => {
				if (x.n === null) problems.push(`task ${x.t.id} has no number in its key ${x.t.key}`);
				return x.n !== null;
			})
			.sort((a, b) => a.n - b.n);
		let expect = 1;
		for (const { t, n } of mine) {
			if (n < expect) {
				problems.push(`task ${t.id}: key ${t.key} repeats number ${n}`);
				continue;
			}
			for (; expect < n; expect++)
				steps.push({
					key: mig(`${p.projectId}-${expect}`, "gap"),
					op: "placeholder",
					projectId: p.projectId,
					number: expect,
					who: BB,
				});
			const who = ownerOf(t.orchestratorThreadId, p.projectId);
			const labels: Record<string, string> = { [LABEL.migAt]: iso(t.createdAt), [LABEL.migId]: t.id };
			for (const l of linksOf_.get(t.id) ?? []) labels[LABEL.link(l.threadId)] = l.kind ?? "worker";
			steps.push({
				key: mig(t.id, "task"),
				op: "task",
				old: t.id,
				projectId: p.projectId,
				number: n,
				who,
				text: encodeTaskText(t.title, t.description),
				labels,
			});
			expect = n + 1;
		}
	}
	for (const t of tasks)
		if (!projectOf.has(t.projectId))
			problems.push(`task ${t.id} (${t.key}) names project ${t.projectId}, which isn't in the store`);
	const imported = new Set(steps.flatMap((s) => (s.op === "task" ? [s.old] : [])));

	// per task: prompt, outcomes, summary, messages
	for (const t of tasks) {
		if (!imported.has(t.id)) continue;
		const who = ownerOf(t.orchestratorThreadId, t.projectId);
		if (t.prompt?.text.trim())
			steps.push({
				key: mig(t.id, "prompt"),
				op: "reply",
				re: { old: t.id },
				who,
				text: t.prompt.text,
				labels: { [LABEL.prompt]: t.prompt.threadId ?? "1", [LABEL.migAt]: iso(t.prompt.at) },
			});
	}
	const outcomes = [...legacy.outcomes].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
	for (const o of outcomes) {
		const t = taskById.get(o.taskId);
		if (!t || !imported.has(t.id)) {
			problems.push(`outcome ${o.id} names task ${o.taskId}, which isn't imported`);
			continue;
		}
		steps.push({
			key: mig(o.id, "outcome"),
			op: "reply",
			re: { old: t.id },
			who:
				o.source === "summarizer" ? SUMMARY : o.source === "plugin" ? BB : ownerOf(t.orchestratorThreadId, t.projectId),
			text: o.text,
			labels: {
				[LABEL.outcome]: o.kind,
				...(o.threadId ? { [LABEL.outcomeThread]: o.threadId } : {}),
				[LABEL.migAt]: iso(o.at),
			},
		});
	}
	for (const t of tasks) {
		if (!imported.has(t.id) || !t.summary?.text.trim()) continue;
		steps.push({
			key: mig(t.id, "summary"),
			op: "reply",
			re: { old: t.id },
			who: SUMMARY,
			text: t.summary.text,
			labels: { [LABEL.summary]: "ai", [LABEL.migAt]: iso(t.summary.writtenAt ?? t.summary.at) },
			summaryOf: t.id,
		});
	}
	for (const m of [...legacy.messages].sort((a, b) => a.at - b.at)) {
		if (!imported.has(m.taskId)) {
			problems.push(`message ${m.id} names task ${m.taskId}, which isn't imported`);
			continue;
		}
		const r = deliveryLabels({ status: RECEIPT[m.delivery] ?? "skipped", thread: null, at: m.at, error: m.error });
		steps.push({
			key: mig(m.id, "message"),
			op: "reply",
			re: { old: m.taskId },
			who: USER,
			text: m.text,
			labels: { ...r.set, [LABEL.migAt]: iso(m.at) },
		});
	}

	// items, oldest first
	const fit = { ask: 0, legacy: 0 };
	const items = [...legacy.items].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	for (const i of items) {
		const projectId = i.projectId && projectOf.has(i.projectId) ? i.projectId : null;
		const bbOwned = i.source === "auto" || i.source === "native";
		const who = bbOwned ? BB : ownerOf(i.filedByThreadId ?? i.orchestratorThreadId, projectId);
		const f = fitItem(i);
		fit[f.schema === SCHEMA.ask ? "ask" : "legacy"]++;
		const labels: Record<string, string> = { [LABEL.migAt]: iso(i.createdAt), [LABEL.migId]: i.id };
		if (i.sourceThreadId) labels[LABEL.source] = i.sourceThreadId;
		if (i.dueAt) labels[LABEL.due] = iso(i.dueAt);
		if (bbOwned && i.native)
			Object.assign(
				labels,
				bbOriginLabels({
					is: "native",
					thread: i.native.threadId,
					interaction: i.native.interactionId,
					form: i.kind === "question" ? "question" : "approval",
				}),
			);
		else if (bbOwned && i.kind === "failed" && i.sourceThreadId)
			Object.assign(
				labels,
				bbOriginLabels({
					is: "failure",
					thread: i.sourceThreadId,
					request: i.failedRequestId,
					seq: i.failureSeq ?? null,
				}),
			);
		const task = i.taskId && imported.has(i.taskId) ? { old: i.taskId } : null;
		if (i.taskId && !task)
			problems.push(`item ${i.id} names task ${i.taskId}, which isn't imported; it comes in without the link`);
		steps.push({
			key: mig(i.id, "item"),
			op: "item",
			old: i.id,
			projectId,
			who,
			text: f.text,
			labels,
			task,
			hold: { kind: i.kind, reason: oneLine(f.ask, 1000) },
		});
		const ref = { old: i.id };
		if (i.answer && i.state !== "waiting") {
			const block = answerBlockOf(i);
			const words = i.answer.text.trim() || (i.state === "dismissed" ? "Dismissed." : "Answered.");
			const receipt = i.delivery
				? deliveryLabels({
						status: RECEIPT[i.delivery.status] ?? "skipped",
						thread: null,
						at: i.delivery.at,
						error: i.delivery.error,
					}).set
				: {};
			steps.push({
				key: mig(i.id, "answer"),
				op: "reply",
				re: ref,
				who: USER,
				text: encodeAnswerText(
					block.action === "dismiss" && !/^dismissed/i.test(words) ? `Dismissed: ${words}` : words,
					block,
				),
				labels: { ...receipt, [LABEL.migAt]: iso(i.answer.at) },
			});
		}
		if (i.next.length)
			steps.push({
				key: mig(i.id, "history"),
				op: "reply",
				re: ref,
				who: bbOwned ? BB : { role: "bot", profile: "inbox" },
				text: i.next.map((n) => `- ${n.text}`).join("\n"),
				labels: { history: String(i.next.length), [LABEL.migAt]: iso(i.next[0]!.at) },
			});
		if (i.state === "answered" || i.state === "sending")
			steps.push({ key: mig(i.id, "unblock"), op: "unblock", ref, who: USER });
		if (i.state === "resolved") {
			steps.push({ key: mig(i.id, "unblock"), op: "unblock", ref, who: USER });
			const result = [...i.next].reverse().find((n) => n.tone === "ok")?.text ?? i.next.at(-1)?.text ?? "Resolved";
			steps.push({ key: mig(i.id, "close"), op: "close", ref, who, result });
		}
		if (i.state === "dismissed")
			steps.push({
				key: mig(i.id, "cancel"),
				op: "cancel",
				ref,
				who: USER,
				reason: i.answer?.text.trim() || "Dismissed",
			});
		if (i.state === "waiting" && i.snooze)
			steps.push({ key: mig(i.id, "snooze"), op: "snooze", ref, until: i.snooze.until ?? "change" });
	}

	// task end states last
	const derived: string[] = [];
	for (const t of tasks) {
		if (!imported.has(t.id)) continue;
		const ref = { old: t.id };
		const who = ownerOf(t.orchestratorThreadId, t.projectId);
		const reason = t.stateReason?.trim() || null;
		const waits = waitsOn(t, items);
		if (waits.derived) {
			derived.push(t.key);
			steps.push({ key: mig(t.id, "needs"), op: "needs", ref, who, needs: waits.items.map((i) => ({ old: i.id })) });
		}
		switch (t.state) {
			case "needs": {
				const needs = waits.items.map((i) => ({ old: i.id }));
				if (needs.length) steps.push({ key: mig(t.id, "needs"), op: "needs", ref, who, needs });
				else
					steps.push({
						key: mig(t.id, "block"),
						op: "block",
						ref,
						who,
						kind: "needs",
						reason: reason ?? "Waits on the user",
					});
				break;
			}
			case "review":
				steps.push({
					key: mig(t.id, "block"),
					op: "block",
					ref,
					who,
					kind: "review",
					reason: reason ?? "Ready for review",
				});
				break;
			case "stuck":
				steps.push({ key: mig(t.id, "block"), op: "block", ref, who, kind: "stuck", reason: reason ?? "Stuck" });
				break;
			case "done": {
				const done = [...outcomes].reverse().find((o) => o.taskId === t.id && o.kind === "done");
				steps.push({ key: mig(t.id, "close"), op: "close", ref, who, result: reason ?? done?.text ?? "Done" });
				break;
			}
			case "failed":
				steps.push({ key: mig(t.id, "fail"), op: "fail", ref, who, reason: reason ?? "Failed" });
				break;
			case "cancelled":
				steps.push({ key: mig(t.id, "cancel"), op: "cancel", ref, who, reason: reason ?? "Cancelled" });
				break;
			default:
				break;
		}
	}
	return { steps, fit, problems, derived };
}

// ---- apply ---------------------------------------------------------------------------------------

export type Tokens = { user: string; bot: string; main: string | null; orch: string | null };
export type Applied = { written: number; skipped: number; failed: { oldId: string; error: string }[] };

/** The board (and its slugs) as the apply sees it. Read fresh, so a rerun picks up where it stopped. */
type Live = {
	projects: Map<string, { root: WireMessage; slug: string }>;
	byMigId: Map<string, WireMessage>;
	config: WireMessage | null;
	ordersRoot: WireMessage | null;
	orders: WireMessage[];
};

async function readLive(client: ObClient, who: Identity): Promise<Live> {
	const [projects, config, orders, tasks, items] = await Promise.all([
		client.allThreads(who, CHANNEL.projects),
		client.allThreads(who, CHANNEL.config),
		client.allThreads(who, CHANNEL.orders),
		client.allTasks(who, CHANNEL.tasksTree),
		client.allTasks(who, CHANNEL.inboxTree),
	]);
	const live: Live = {
		projects: new Map(),
		byMigId: new Map(),
		config: config[0]?.message ?? null,
		ordersRoot: orders[0]?.message ?? null,
		orders: [],
	};
	for (const s of projects) {
		const p = s.message.labels;
		if (p[LABEL.project] && p[LABEL.slug] && !live.projects.has(p[LABEL.project]!))
			live.projects.set(p[LABEL.project]!, { root: s.message, slug: p[LABEL.slug]! });
	}
	for (const s of [...tasks, ...items]) {
		const id = s.message.labels[LABEL.migId];
		if (id) live.byMigId.set(id, s.message);
	}
	if (live.ordersRoot) live.orders = (await client.allReplies(who, live.ordersRoot.id)).replies;
	return live;
}

/**
 * Runs the plan against `client`'s board. Each write carries its step key as the idempotency
 * id, or checks the state first, so a rerun writes only what is missing.
 */
export async function apply(
	client: ObClient,
	tokens: Tokens,
	p: Plan,
	opts: { onProgress?: (done: number, total: number) => void; admin?: Identity } = {},
): Promise<Applied> {
	if (!tokens.main || !tokens.orch)
		throw new Error("The migration writes as Main and the orchestrators: set mainToken and orchToken first.");
	const ids: Record<Role, string> = { user: tokens.user, main: tokens.main, orch: tokens.orch, bot: tokens.bot };
	const live0Who: Identity = { token: tokens.bot, profile: "bb" };
	const userWho: Identity = { token: tokens.user };
	if (await rulesOn(client, userWho))
		throw new Error("Turn the inbox rules off before importing: legacy items would be refused.");
	// The notifier's registration (the plugin's token). With it, OB queues a match for every
	// imported answer, message and cancel, and the notifier would send old answers again.
	const { watchers } = await client.watchers({ token: tokens.bot });
	if (watchers.some((w) => Object.keys(w.watch).length))
		throw new Error(
			"Turn the watchers off in Setup before importing: OB would queue every imported answer for the notifier, which would send it again.",
		);
	await registerSchemas(client, opts.admin ?? userWho);
	for (const rule of NUMBERING) await client.setRule(opts.admin ?? userWho, rule);
	const live = await readLive(client, live0Who);
	const refs = new Map<string, string>();
	for (const [oldId, m] of live.byMigId) refs.set(oldId, m.id);
	const roots = new Map<string, WireMessage>();
	const out: Applied = { written: 0, skipped: 0, failed: [] };
	const as = (w: Who, slug?: (projectId: string) => string): Identity => ({
		token: ids[w.role],
		profile: w.profile?.startsWith("@") ? (slug ?? slugOf)(w.profile.slice(1)) : w.profile,
	});
	const slugOf = (projectId: string) => {
		const s = live.projects.get(projectId)?.slug;
		if (!s) throw new Error(`project ${projectId} has no registry root yet`);
		return s;
	};
	const ref = (r: Ref) => {
		const id = refs.get(r.old);
		if (!id) throw new Error(`${r.old} isn't on the board yet`);
		return id;
	};
	const take = (m: WireMessage) => {
		roots.set(m.id, m);
		const mid = m.labels[LABEL.migId];
		if (mid) refs.set(mid, m.id);
		return m;
	};
	const state = async (id: string) => {
		const have = roots.get(id);
		if (have) return have;
		return take((await client.thread(live0Who, id, { limit: 1 })).message);
	};
	const failedRefs = new Set<string>();
	let done = 0;
	for (const step of p.steps) {
		done++;
		opts.onProgress?.(done, p.steps.length);
		const oldId = "old" in step ? step.old : "ref" in step ? step.ref.old : "re" in step ? step.re.old : step.key;
		if (failedRefs.has(oldId)) {
			out.failed.push({ oldId: step.key, error: `skipped: ${oldId} failed earlier` });
			continue;
		}
		try {
			const wrote = await run(step);
			if (wrote) out.written++;
			else out.skipped++;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			out.failed.push({ oldId: step.key, error: message });
			if (step.op === "task" || step.op === "item") failedRefs.add(step.old);
		}
	}
	return out;

	async function run(step: Step): Promise<boolean> {
		switch (step.op) {
			case "config": {
				if (!live.config)
					live.config = await client.post(userWho, {
						channel: CHANNEL.config,
						text: "bb Tasks configuration",
						id: ID.config,
					});
				const missing = Object.entries(step.set).filter(([k, v]) => live.config!.labels[k] !== v);
				if (!missing.length) return false;
				live.config = await client.label(userWho, live.config.id, { set: Object.fromEntries(missing) });
				return true;
			}
			case "orders": {
				if (!live.ordersRoot)
					live.ordersRoot = await client.post(userWho, {
						channel: CHANNEL.orders,
						text: "Standing orders",
						id: ID.orders,
					});
				if (live.orders.some((o) => prose(o.text) === step.text.trim())) return false;
				await client.post(userWho, { re: live.ordersRoot.id, text: step.text, id: step.key });
				return true;
			}
			case "project": {
				const have = live.projects.get(step.projectId);
				const want: Record<string, string> = { [LABEL.prefix]: step.prefix, [LABEL.color]: step.color };
				if (step.orch) want[LABEL.orch] = step.orch;
				if (step.oldSummarizer) want[LABEL.migSummarizer] = step.oldSummarizer;
				if (have) {
					const missing = Object.entries(want).filter(([k, v]) => have.root.labels[k] !== v);
					// An import before mig.summarizer put the old thread where this plugin's summarizer reads it.
					const unset =
						step.oldSummarizer && have.root.labels[LABEL.summarizer] === step.oldSummarizer ? [LABEL.summarizer] : [];
					if (!missing.length && !unset.length) return false;
					have.root = await client.label({ token: tokens.bot, profile: "bb" }, have.root.id, {
						...(missing.length ? { set: Object.fromEntries(missing) } : {}),
						...(unset.length ? { unset } : {}),
					});
					return true;
				}
				const taken = new Set([...live.projects.values()].map((x) => x.slug));
				const slug = slugFor(step.prefix, taken);
				const root = await client.post(
					{ token: tokens.bot, profile: "bb" },
					{
						channel: CHANNEL.projects,
						text: step.name,
						id: step.key,
						labels: {
							...projectLabels({ projectId: step.projectId, slug, prefix: step.prefix, color: step.color }),
							...want,
						},
					},
				);
				live.projects.set(step.projectId, { root, slug: root.labels[LABEL.slug] ?? slug });
				return true;
			}
			case "placeholder": {
				const had = live.byMigId.get(step.key);
				if (had?.task?.state === "canceled") return false;
				const slug = slugOf(step.projectId);
				const res = await client.createTask(as(step.who), {
					channel: CHANNEL.tasks(slug),
					text: `Number ${step.number} was never used in the old store`,
					id: step.key,
					labels: { [LABEL.migId]: step.key, [LABEL.migGap]: "1" },
				});
				take(res.task);
				if (numberOf(res.task) !== step.number)
					throw new Error(`placeholder got number ${numberOf(res.task)}, wanted ${step.number}`);
				if (res.task.task?.state !== "canceled")
					take((await client.cancel(as(step.who), res.task.id, "A gap in the old numbering")).task);
				return true;
			}
			case "task": {
				if (live.byMigId.has(step.old)) return false;
				const slug = slugOf(step.projectId);
				const res = await client.createTask(as(step.who), {
					channel: CHANNEL.tasks(slug),
					text: step.text,
					labels: step.labels,
					id: step.key,
				});
				take(res.task);
				const n = numberOf(res.task);
				if (n !== step.number)
					throw new Error(
						`${step.old} got number ${n}, wanted ${step.number}: tasks/${slug} had tasks before the import`,
					);
				return true;
			}
			case "item": {
				if (live.byMigId.has(step.old)) return false;
				const slug = step.projectId ? slugOf(step.projectId) : "main";
				const labels = { ...step.labels, ...(step.task ? { [LABEL.task]: ref(step.task) } : {}) };
				const res = await client.createTask(as(step.who), {
					channel: CHANNEL.inbox(slug),
					text: step.text,
					labels,
					id: step.key,
					hold: step.hold,
				});
				take(res.task);
				return true;
			}
			case "reply": {
				const re = ref(step.re);
				const who = as(step.who);
				const existing = await client.posted(who, step.key);
				if (existing) return false;
				await client.post(who, { re, text: step.text, labels: step.labels, id: step.key });
				return true;
			}
			case "unblock": {
				const id = ref(step.ref);
				const m = await state(id);
				if (m.task?.state !== "blocked") return false;
				take((await client.unblock(as(step.who), id)).task);
				return true;
			}
			case "close":
			case "fail": {
				const id = ref(step.ref);
				const m = await state(id);
				const s = m.task?.state;
				if (s === "completed" || s === "failed" || s === "canceled") return false;
				const who = as(step.who);
				const claimed = await client.claim(who, id, { lease: 60, token: claimToken(step.key) });
				take(claimed.task);
				const proof = { epoch: claimed.claim.epoch, token: claimed.claim.token };
				const res =
					step.op === "close"
						? await client.complete(who, id, { ...proof, result: oneLine(step.result, 1000) })
						: await client.fail(who, id, { ...proof, reason: oneLine(step.reason, 1000) });
				take(res.task);
				return true;
			}
			case "cancel": {
				const id = ref(step.ref);
				const m = await state(id);
				const s = m.task?.state;
				if (s === "completed" || s === "canceled") return false;
				try {
					take((await client.cancel(as(step.who), id, oneLine(step.reason, 1000))).task);
				} catch (error) {
					if (!isObError(error, "task_finished")) throw error;
					return false;
				}
				return true;
			}
			case "block": {
				const id = ref(step.ref);
				const m = await state(id);
				if (m.task?.state === "blocked") return false;
				take((await client.block(as(step.who), id, { kind: step.kind, reason: oneLine(step.reason, 1000) })).task);
				return true;
			}
			case "needs": {
				const id = ref(step.ref);
				const want = step.needs.map(ref);
				const m = await state(id);
				const have = m.task?.needs ?? [];
				if (have.length === want.length && want.every((n) => have.includes(n))) return false;
				take((await client.needs(as(step.who), id, want)).task);
				return true;
			}
			case "snooze": {
				const id = ref(step.ref);
				const m = await state(id);
				const value = encodeSnooze(step.until, m.revision);
				if (m.labels[LABEL.snooze] === value) return false;
				take(await client.label(userWho, id, { set: { [LABEL.snooze]: value } }));
				return true;
			}
		}
	}
}

// ---- reconcile --------------------------------------------------------------------------------

export type Reconciled = { counts: Record<string, { old: number; ob: number }>; differences: string[] };

const TASK_STATE: Record<LTask["state"], string[]> = {
	queued: ["ready"],
	working: ["ready", "claimed"],
	needs: ["waiting", "blocked"],
	stuck: ["blocked"],
	review: ["blocked"],
	failed: ["failed"],
	done: ["completed"],
	cancelled: ["canceled"],
};
const ITEM_STATE: Record<LItem["state"], string[]> = {
	waiting: ["blocked"],
	sending: ["ready", "claimed"],
	answered: ["ready", "claimed"],
	resolved: ["completed"],
	dismissed: ["canceled"],
};

/** Count by count and field by field. Read-only on both sides. Empty differences: reconciled. */
export async function reconcile(client: ObClient, who: Identity, legacy: Legacy): Promise<Reconciled> {
	const differences: string[] = [];
	const diff = (what: string, old: unknown, ob: unknown) => {
		if (JSON.stringify(old) !== JSON.stringify(ob))
			differences.push(`${what}: old ${JSON.stringify(old)}, OB ${JSON.stringify(ob)}`);
	};
	const [projects, config, orders, tasks, items] = await Promise.all([
		client.allThreads(who, CHANNEL.projects),
		client.allThreads(who, CHANNEL.config),
		client.allThreads(who, CHANNEL.orders),
		client.allTasks(who, CHANNEL.tasksTree),
		client.allTasks(who, CHANNEL.inboxTree),
	]);
	const byMig = new Map<string, WireSummary>();
	for (const s of [...tasks, ...items]) {
		const id = s.message.labels[LABEL.migId];
		if (id) byMig.set(id, s);
	}
	const replies = new Map<string, WireMessage[]>();
	const repliesOf = async (id: string) => {
		let r = replies.get(id);
		if (!r) {
			r = (await client.allReplies(who, id)).replies.filter((m) => !m.deleted);
			replies.set(id, r);
		}
		return r;
	};

	// config and orders
	const c = legacy.config;
	const root = config[0]?.message ?? null;
	if (c) {
		diff("config main", c.mainThreadId, root?.labels[LABEL.main] ?? null);
		diff("config main model", modelKey(c.mainModel), modelKey(decodeModel(root?.labels[LABEL.mainModel])));
		diff("config summary model", modelKey(c.summarizerModel), modelKey(decodeModel(root?.labels[LABEL.summaryModel])));
		const newest = orders[0] ? (await repliesOf(orders[0].message.id)).at(-1) : undefined;
		diff("standing orders", c.orchestratorInstructions.trim(), newest ? prose(newest.text) : "");
	}

	// projects
	const reg = new Map<string, WireMessage>();
	for (const s of projects) if (s.message.labels[LABEL.project]) reg.set(s.message.labels[LABEL.project]!, s.message);
	const counts: Reconciled["counts"] = {};
	const count = (k: string, old: number, ob: number) => {
		counts[k] = { old, ob };
		if (old !== ob) differences.push(`${k}: old ${old}, OB ${ob}`);
	};
	count("projects", legacy.projects.length, legacy.projects.filter((p) => reg.has(p.projectId)).length);
	count(
		"projects with an orchestrator",
		legacy.projects.filter((p) => p.orchestratorThreadId).length,
		legacy.projects.filter((p) => reg.get(p.projectId)?.labels[LABEL.orch]).length,
	);
	count(
		"projects with a summarizer",
		legacy.projects.filter((p) => p.summarizerThreadId).length,
		legacy.projects.filter((p) => reg.get(p.projectId)?.labels[LABEL.migSummarizer]).length,
	);
	for (const p of legacy.projects) {
		const r = reg.get(p.projectId);
		if (!r) continue;
		diff(`project ${p.projectId} prefix`, p.keyPrefix, r.labels[LABEL.prefix]);
		diff(`project ${p.projectId} orchestrator`, p.orchestratorThreadId, r.labels[LABEL.orch] ?? null);
		diff(`project ${p.projectId} summarizer`, p.summarizerThreadId, r.labels[LABEL.migSummarizer] ?? null);
		if (p.summarizerThreadId && r.labels[LABEL.summarizer] === p.summarizerThreadId)
			differences.push(`project ${p.projectId}: the old summarizer thread is set as this plugin's`);
	}

	// tasks
	const obTasks = legacy.tasks.map((t) => byMig.get(t.id));
	count("tasks", legacy.tasks.length, obTasks.filter(Boolean).length);
	// By the status the old views showed: a never-set task with waiting items showed "needs".
	const shown = (t: LTask): LTask["state"] => (waitsOn(t, legacy.items).derived ? "needs" : t.state);
	for (const state of Object.keys(TASK_STATE) as LTask["state"][]) {
		const mine = legacy.tasks.filter((t) => shown(t) === state);
		count(
			`tasks ${state}`,
			mine.length,
			mine.filter((t) => TASK_STATE[state].includes(byMig.get(t.id)?.message.task?.state ?? "")).length,
		);
	}
	let links = 0;
	let outcomes = 0;
	let messages = 0;
	for (const t of legacy.tasks) {
		const s = byMig.get(t.id);
		if (!s) continue;
		const m = s.message;
		const k = `task ${t.key}`;
		diff(`${k} number`, numberOfKey(t.key), numberOf(m));
		const text = decodeTaskText(m.text);
		diff(`${k} title`, t.title.trim(), text.title);
		diff(`${k} description`, t.description.trim(), text.description);
		const kind = t.state === "review" ? "review" : t.state === "stuck" ? "stuck" : null;
		if (kind) diff(`${k} hold`, kind, m.task?.blocked?.kind ?? null);
		const want = legacy.links
			.filter((l) => l.taskId === t.id)
			.map((l) => `${l.threadId}=${l.kind ?? "worker"}`)
			.sort();
		const have = linksOf(m.labels)
			.map((l) => `${l.thread}=${l.as}`)
			.sort();
		diff(`${k} links`, [...new Set(want)], have);
		links += have.length;
		const r = await repliesOf(m.id);
		const wantOutcomes = legacy.outcomes
			.filter((o) => o.taskId === t.id)
			.map((o) => `${o.kind}:${o.text.trim()}`)
			.sort();
		const haveOutcomes = r
			.filter((x) => x.labels[LABEL.outcome])
			.map((x) => `${x.labels[LABEL.outcome]}:${prose(x.text)}`)
			.sort();
		diff(`${k} outcomes`, wantOutcomes, haveOutcomes);
		outcomes += haveOutcomes.length;
		diff(
			`${k} prompt`,
			t.prompt?.text.trim() || null,
			prose(r.find((x) => x.labels[LABEL.prompt] !== undefined)?.text ?? "") || null,
		);
		diff(
			`${k} summary`,
			t.summary?.text.trim() || null,
			prose(r.find((x) => x.labels[LABEL.summary] !== undefined)?.text ?? "") || null,
		);
		const wantMsgs = legacy.messages
			.filter((x) => x.taskId === t.id)
			.map((x) => x.text.trim())
			.sort();
		const haveMsgs = r
			.filter(
				(x) =>
					x.by.principal !== "" &&
					x.labels[LABEL.migAt] &&
					!x.labels[LABEL.outcome] &&
					x.labels[LABEL.prompt] === undefined &&
					x.labels[LABEL.summary] === undefined,
			)
			.map((x) => prose(x.text))
			.sort();
		diff(`${k} messages`, wantMsgs, haveMsgs);
		messages += haveMsgs.length;
	}
	count("task links", new Set(legacy.links.map((l) => `${l.taskId}:${l.threadId}`)).size, links);
	count("outcomes", legacy.outcomes.length, outcomes);
	count("task messages", legacy.messages.length, messages);

	// items
	count("items", legacy.items.length, legacy.items.filter((i) => byMig.has(i.id)).length);
	for (const state of Object.keys(ITEM_STATE) as LItem["state"][]) {
		const mine = legacy.items.filter((i) => i.state === state);
		count(
			`items ${state}`,
			mine.length,
			mine.filter((i) => ITEM_STATE[state].includes(byMig.get(i.id)?.message.task?.state ?? "")).length,
		);
	}
	for (const kind of [...new Set(legacy.items.map((i) => i.kind))].sort()) {
		const mine = legacy.items.filter((i) => i.kind === kind);
		count(
			`items ${kind}`,
			mine.length,
			mine.filter(
				(i) =>
					blockOf(byMig.get(i.id)?.message ?? ({ blocks: [] } as never), SCHEMA.ask, SCHEMA.legacyAsk)?.data.kind ===
					kind,
			).length,
		);
	}
	for (const i of legacy.items) {
		const s = byMig.get(i.id);
		if (!s) continue;
		const m = s.message;
		const k = `item ${i.id}`;
		const block = blockOf(m, SCHEMA.ask, SCHEMA.legacyAsk);
		if (!block) {
			differences.push(`${k}: no bb.ask block`);
			continue;
		}
		const d = block.data as Record<string, unknown>;
		const all = `${String(d.ask)}\n${String(d.why ?? "")}\n${prose(m.text)}`.replace(/\s+/g, " ");
		const has = (what: string, text: string) => {
			if (text.trim() && !all.includes(text.replace(/\s+/g, " ").trim()))
				differences.push(`${k} ${what}: the old text isn't on OB in full`);
		};
		has("ask", i.ask);
		has("why", i.why);
		if (i.details) has("details", i.details);
		diff(
			`${k} options`,
			i.options.map((o) => o.label),
			((d.options as { label: string }[] | undefined) ?? []).map((o) => o.label),
		);
		diff(`${k} pick`, i.pickIndex ?? null, (d.pick as number | undefined) ?? null);
		diff(
			`${k} steps`,
			(i.steps ?? []).map((x) => x.do),
			((d.steps as { do: string }[] | undefined) ?? []).map((x) => x.do),
		);
		diff(`${k} task`, i.taskId ? (byMig.get(i.taskId)?.message.id ?? "missing") : null, m.labels[LABEL.task] ?? null);
		diff(`${k} due`, i.dueAt ? iso(i.dueAt) : null, m.labels[LABEL.due] ?? null);
		diff(`${k} source`, i.sourceThreadId, m.labels[LABEL.source] ?? null);
		if (i.state === "waiting" && i.snooze)
			diff(`${k} snooze`, i.snooze.until ?? "change", decodeSnooze(m.labels[LABEL.snooze])?.until ?? null);
		if (i.answer && i.state !== "waiting") {
			const r = await repliesOf(m.id);
			const reply = r.find((x) => decodeAnswerBlock(x));
			const words = prose(reply?.text ?? "");
			if (!reply) differences.push(`${k}: the answer isn't on OB`);
			else if (i.answer.text.trim() && !words.includes(i.answer.text.trim()))
				diff(`${k} answer`, i.answer.text.trim(), words);
			if (reply && i.delivery)
				diff(`${k} delivery`, RECEIPT[i.delivery.status] ?? "skipped", decodeDelivery(reply.labels)?.status ?? null);
		}
		if (i.state === "resolved") {
			const result = [...i.next].reverse().find((n) => n.tone === "ok")?.text ?? i.next.at(-1)?.text ?? "Resolved";
			diff(`${k} result`, oneLine(result, 1000), m.task?.result ?? null);
		}
	}
	// tasks that wait on items: stored "needs", and the old views' derived wait
	for (const t of legacy.tasks) {
		const m = byMig.get(t.id)?.message;
		if (!m) continue;
		const want = waitsOn(t, legacy.items)
			.items.map((i) => byMig.get(i.id)?.message.id ?? "missing")
			.sort();
		if (want.length) diff(`task ${t.key} needs`, want, [...(m.task?.needs ?? [])].sort());
	}
	return { counts, differences };
}

const modelKey = (m: ModelChoice | Model | null) => (m ? `${m.providerId}/${m.model}/${m.reasoningLevel ?? ""}` : null);

export function writeReport(path: string, report: unknown): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
	return path;
}

export { ENFORCED, defaultPrefix };
