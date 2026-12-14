// A database in the old plugin's format: the CREATE statements of the old server/db.ts
// migrations, rows as the old store wrote them. Covers every item kind and state, every task
// state, needs, review and stuck holds, snoozes, delivery states and the standing orders.

import { DatabaseSync } from "node:sqlite";

// From the old server/db.ts migrations (the CREATE statements; the UPDATE ones only backfill).
const SCHEMA = [
	`CREATE TABLE config (id TEXT PRIMARY KEY CHECK (id = 'config'), data TEXT NOT NULL)`,
	`CREATE TABLE projects (id TEXT PRIMARY KEY, prefix TEXT NOT NULL UNIQUE, data TEXT NOT NULL)`,
	`CREATE TABLE tasks (id TEXT PRIMARY KEY, task_key TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, data TEXT NOT NULL)`,
	`CREATE INDEX tasks_project ON tasks(project_id)`,
	`CREATE TABLE task_threads (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL)`,
	`CREATE INDEX task_threads_task ON task_threads(task_id)`,
	`CREATE TABLE outcomes (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL)`,
	`CREATE INDEX outcomes_task ON outcomes(task_id)`,
	`CREATE TABLE inbox_items (id TEXT PRIMARY KEY, dedupe_key TEXT UNIQUE, task_id TEXT, data TEXT NOT NULL)`,
	`CREATE INDEX inbox_items_task ON inbox_items(task_id)`,
	`CREATE TABLE task_messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL)`,
];

export const T = Date.parse("2026-10-01T09:00:00Z");
const H = 3600_000;
const opus = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
const haiku = { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" };

const STEPS = [
	{
		do: "Open the receipts settings page",
		where: "https://lumen.test/settings/receipts",
		check: "The page shows a Receipts token field",
	},
	{
		do: "Add the token name",
		where: "Lumen > Settings > Receipts",
		values: [{ label: "Name", value: "RECEIPTS_TOKEN" }],
		check: "Receipts shows Connected in green",
	},
];

type Row = Record<string, unknown>;

function task(n: number, prefix: string, projectId: string, state: string, over: Row = {}): Row {
	return {
		id: `tsk_${prefix.toLowerCase()}${n}`,
		key: `${prefix}-${n}`,
		projectId,
		title: `${prefix} task ${n}`,
		description: `Make ${prefix} thing ${n} work.`,
		state,
		stateReason: null,
		stateSetAt: null,
		orchestratorThreadId: "thr_orch",
		prompt: null,
		summary: null,
		stateChangedAt: null,
		createdAt: T + n * H,
		updatedAt: T + n * H + 60_000,
		doneAt: ["done", "failed", "cancelled"].includes(state) ? T + n * H + 120_000 : null,
		...over,
	};
}

function item(id: string, kind: string, state: string, over: Row = {}): Row {
	return {
		id,
		projectId: "proj_lin",
		projectName: "Lumen",
		projectColor: "#336699",
		taskId: null,
		taskKey: null,
		kind,
		ask: `What about ${id}?`,
		why: "The worker needs it. It stops the task.",
		options: [],
		pickIndex: null,
		blocksWork: false,
		dueAt: null,
		band: "goes_on",
		evidence: [],
		steps: ["action", "approval", "secret", "review"].includes(kind) ? STEPS : [],
		details: null,
		needsOutput: false,
		agentCanRun: false,
		originalMessage: null,
		secret: null,
		native: null,
		orchestrator: null,
		sourceThread: null,
		quick: null,
		state,
		answer: null,
		delivery: null,
		next: [],
		snooze: null,
		source: "tool",
		createdAt: T + 20 * H,
		updatedAt: T + 20 * H,
		nativeSignature: null,
		orchestratorThreadId: "thr_orch",
		sourceThreadId: "thr_w1",
		filedByThreadId: "thr_orch",
		dedupeKey: null,
		failedRequestId: null,
		failureSeq: null,
		actionLabel: null,
		fallbackRecorded: false,
		queuedMessageId: null,
		dispatchedAt: null,
		...over,
	};
}

export const FIXTURE = {
	config: {
		mainThreadId: "thr_main",
		mainModel: opus,
		orchestratorInstructions: "Use pnpm. Open PRs against main.\nNever deploy on Fridays.",
		summarizerModel: haiku,
		setupDone: true,
		defaultsInitialized: true,
		mainWatch: null,
	},
	projects: [
		{
			projectId: "proj_lin",
			name: "Lumen",
			keyPrefix: "LIN",
			color: "#336699",
			orchestratorThreadId: "thr_orch",
			summarizerThreadId: "thr_sum",
			nextTaskNumber: 11,
		},
		{
			projectId: "proj_har",
			name: "Harbor API",
			keyPrefix: "HAR",
			color: "#AA5500",
			orchestratorThreadId: null,
			summarizerThreadId: null,
			nextTaskNumber: 3,
		},
	],
	tasks: [
		task(1, "LIN", "proj_lin", "queued"),
		task(2, "LIN", "proj_lin", "working", {
			prompt: { text: "Build the receipt view.", threadId: "thr_w2", seq: 1, at: T + 2 * H },
		}),
		task(3, "LIN", "proj_lin", "needs"),
		// LIN-4 never existed: the number was used by a task deleted before the move.
		task(5, "LIN", "proj_lin", "stuck", { stateReason: "The build cache is corrupt" }),
		task(6, "LIN", "proj_lin", "review", { stateReason: "PR #42 is ready" }),
		task(7, "LIN", "proj_lin", "done", {
			stateReason: "Shipped in PR #40",
			summary: { text: "Shipped the upload flow.", at: T + 8 * H, writtenAt: T + 8 * H, status: "ok", error: null },
		}),
		task(8, "LIN", "proj_lin", "failed", { stateReason: "The API refuses uploads over 1 MB" }),
		task(9, "LIN", "proj_lin", "cancelled", { stateReason: "Not needed after all" }),
		task(10, "LIN", "proj_lin", "needs", { stateReason: "Waiting on the user" }),
		task(1, "HAR", "proj_har", "needs", { orchestratorThreadId: "thr_main" }),
		// Set explicitly: a waiting item doesn't change what it shows.
		task(2, "HAR", "proj_har", "working", { orchestratorThreadId: "thr_main", stateSetAt: T + 30 * H }),
	],
	links: [
		{
			threadId: "thr_w2",
			taskId: "tsk_lin2",
			kind: "worker",
			source: "spawn",
			parentThreadId: "thr_orch",
			startedAt: T + 2 * H,
			endedAt: null,
		},
		{
			threadId: "thr_w3",
			taskId: "tsk_lin3",
			kind: "worker",
			source: "inferred",
			parentThreadId: "thr_orch",
			startedAt: T + 3 * H,
			endedAt: null,
		},
		{
			threadId: "thr_own",
			taskId: "tsk_lin7",
			kind: "owner",
			source: "attach",
			parentThreadId: null,
			startedAt: T + 7 * H,
			endedAt: T + 8 * H,
		},
		{
			threadId: "thr_w7",
			taskId: "tsk_lin7",
			kind: "worker",
			source: "spawn",
			parentThreadId: "thr_orch",
			startedAt: T + 7 * H,
			endedAt: T + 8 * H,
		},
	],
	outcomes: [
		{
			id: "out_1",
			taskId: "tsk_lin2",
			threadId: "thr_w2",
			at: T + 2 * H + 1,
			kind: "plan",
			text: "Planned the receipt view",
			source: "orchestrator",
		},
		{
			id: "out_2",
			taskId: "tsk_lin7",
			threadId: "thr_w7",
			at: T + 7 * H + 1,
			kind: "pr",
			text: "Opened PR #40",
			source: "summarizer",
		},
		{
			id: "out_3",
			taskId: "tsk_lin7",
			threadId: null,
			at: T + 8 * H,
			kind: "done",
			text: "Shipped in PR #40",
			source: "orchestrator",
		},
		{
			id: "out_4",
			taskId: "tsk_lin8",
			threadId: null,
			at: T + 8 * H + 5,
			kind: "fail",
			text: "A worker failed",
			source: "plugin",
		},
	],
	messages: [
		{
			id: "msg_1",
			taskId: "tsk_lin2",
			at: T + 2 * H + 10,
			text: "Use the new upload API.",
			delivery: "started",
			error: null,
		},
		{
			id: "msg_2",
			taskId: "tsk_lin5",
			at: T + 5 * H + 10,
			text: "Try clearing the cache.",
			delivery: "failed",
			error: "The orchestrator was archived",
		},
	],
	items: [
		item("ibx_decision", "decision", "waiting", {
			taskId: "tsk_lin3",
			taskKey: "LIN-3",
			blocksWork: true,
			options: [
				{ label: "Keep photos on the phone", detail: null },
				{ label: "Upload photos to R2", detail: "Costs a cent a month" },
			],
			pickIndex: 1,
			dueAt: T + 400 * H,
			snooze: { at: T + 21 * H, until: T + 900 * H },
		}),
		item("ibx_decision2", "decision", "waiting", {
			taskId: "tsk_lin3",
			taskKey: "LIN-3",
			options: [
				{ label: "A", detail: null },
				{ label: "B", detail: null },
			],
		}),
		item("ibx_approval", "approval", "resolved", {
			source: "native",
			native: { threadId: "thr_w2", interactionId: "int_7" },
			taskId: "tsk_lin2",
			taskKey: "LIN-2",
			sourceThreadId: "thr_w2",
			answer: { text: "Approved", optionIndex: null, tookPick: false, at: T + 22 * H },
			delivery: { status: "native", at: T + 22 * H, error: null },
			next: [{ at: T + 22 * H, text: "Approved in the thread", tone: "ok" }],
		}),
		item("ibx_action", "action", "sending", {
			taskId: "tsk_lin2",
			needsOutput: true,
			answer: { text: "Done. Output: ok", optionIndex: null, tookPick: false, at: T + 23 * H },
			delivery: { status: "sending", at: T + 23 * H, error: null },
		}),
		item("ibx_secret", "secret", "waiting", {
			secret: {
				names: ["RECEIPTS_TOKEN"],
				writeEnv: "/Users/me/src/lumen/.env",
				purpose: "Uploads",
				threadId: "thr_w2",
			},
		}),
		item("ibx_question", "question", "dismissed", {
			answer: { text: "Not relevant now", optionIndex: null, tookPick: false, at: T + 24 * H },
		}),
		item("ibx_review", "review", "answered", {
			taskId: "tsk_lin6",
			answer: { text: "Looks good", optionIndex: null, tookPick: false, at: T + 25 * H },
			delivery: { status: "failed", at: T + 25 * H, error: "Send unavailable" },
		}),
		item("ibx_blocked", "blocked", "resolved", {
			taskId: "tsk_lin5",
			answer: { text: "Use the backup runner", optionIndex: null, tookPick: false, at: T + 26 * H },
			delivery: { status: "started", at: T + 26 * H, error: null },
			next: [
				{ at: T + 26 * H, text: "Delivered to the orchestrator", tone: "info" },
				{ at: T + 27 * H, text: "Moved the build to the backup runner", tone: "ok" },
			],
		}),
		item("ibx_failed", "failed", "waiting", {
			source: "auto",
			taskId: "tsk_lin8",
			sourceThreadId: "thr_w8",
			failedRequestId: "req_9",
			failureSeq: 12,
			snooze: { at: T + 28 * H, until: null },
		}),
		item("ibx_legacy", "decision", "waiting", {
			taskId: "tsk_lin10",
			options: [
				{
					label:
						"An option label that runs well past the ninety characters that today's rules allow for a single option",
					detail: null,
				},
			],
		}),
		item("ibx_longtitle", "question", "waiting", {
			taskId: "tsk_lin10",
			ask: "Should the receipt importer keep the original file names when it renames the uploads into the date-based folder layout?",
			why: "One. Two. Three. Four. Five. Six.",
		}),
		item("ibx_main", "question", "answered", {
			projectId: null,
			projectName: null,
			orchestratorThreadId: "thr_main",
			filedByThreadId: "thr_main",
			answer: { text: "Option two", optionIndex: 1, tookPick: true, at: T + 29 * H },
			options: [
				{ label: "One", detail: null },
				{ label: "Two", detail: null },
			],
			pickIndex: 1,
			delivery: { status: "queued", at: T + 29 * H, error: null },
		}),
		// LIN-1 is stored queued and was never set: the old views showed it waiting on this.
		item("ibx_derived", "decision", "waiting", {
			taskId: "tsk_lin1",
			blocksWork: true,
			options: [
				{ label: "Keep the old layout", detail: null },
				{ label: "Use the new layout", detail: null },
			],
		}),
		item("ibx_har2", "question", "waiting", {
			projectId: "proj_har",
			taskId: "tsk_har2",
			orchestratorThreadId: "thr_main",
			filedByThreadId: "thr_main",
		}),
		item("ibx_har", "question", "waiting", {
			projectId: "proj_har",
			taskId: "tsk_har1",
			orchestratorThreadId: "thr_main",
			filedByThreadId: "thr_main",
		}),
	],
};

export function buildLegacyDb(path: string): void {
	const db = new DatabaseSync(path);
	for (const s of SCHEMA) db.exec(s);
	const put = (table: string, cols: string[], values: unknown[]) =>
		db
			.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
			.run(...(values as never[]));
	put("config", ["id", "data"], ["config", JSON.stringify(FIXTURE.config)]);
	for (const p of FIXTURE.projects)
		put("projects", ["id", "prefix", "data"], [p.projectId, p.keyPrefix, JSON.stringify(p)]);
	for (const t of FIXTURE.tasks)
		put("tasks", ["id", "task_key", "project_id", "data"], [t.id, t.key, t.projectId, JSON.stringify(t)]);
	for (const l of FIXTURE.links)
		put("task_threads", ["id", "task_id", "data"], [`${l.threadId}:${l.taskId}`, l.taskId, JSON.stringify(l)]);
	for (const o of FIXTURE.outcomes) put("outcomes", ["id", "task_id", "data"], [o.id, o.taskId, JSON.stringify(o)]);
	for (const i of FIXTURE.items)
		put("inbox_items", ["id", "dedupe_key", "task_id", "data"], [i.id, i.dedupeKey, i.taskId, JSON.stringify(i)]);
	for (const m of FIXTURE.messages)
		put("task_messages", ["id", "task_id", "data"], [m.id, m.taskId, JSON.stringify(m)]);
	db.close();
}
