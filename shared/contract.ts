// The one contract between the plugin server and the app (ADR 0001).
// Domain types only (./model): the app never sees an OB wire shape, a token
// or a label key. Inputs are checked with zod at the boundary; outputs are
// typed with z.custom because the server builds them from its own projection.
//
// Reads answer from the server's in-memory projection of the `bb` board, so a
// list of 500 tasks is one RPC and no OB request. Writes go to OB first and
// return the new view once OB accepted them; the projection catches up from
// the event feed. Change this file first, then both sides.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
	ANSWER_ACTIONS,
	type BoardChannel,
	type BoardRow,
	type Config,
	type Counts,
	type Delivery,
	type InboxEntry,
	type Item,
	type Live,
	type Material,
	type Project,
	type Registry,
	type SecretForm,
	type SecretInputSession,
	type TaskDetail,
	type TaskSummary,
	type ThreadId,
	type ThreadRole,
	type TreeNode,
	type RowBadge,
} from "./model";
import type { QueueWait } from "./queue";

export * from "./model";
export * from "./queue";

export const PLUGIN_ID = "board-tasks";

/**
 * The plugin's HTTP route for an OB attachment that an item or task offers as a material:
 * GET ?on=<item or task id>&id=<attachment id>[&download=1]. The server streams it from OB with
 * the plugin's own token; the browser never holds an OB token.
 */
export const ATTACHMENT_ROUTE = "/attachment";
export function attachmentUrl(pluginId: string, on: string, attachmentId: string, download = false): string {
	const q = new URLSearchParams({ on, id: attachmentId, ...(download ? { download: "1" } : {}) });
	return `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${ATTACHMENT_ROUTE}?${q}`;
}

// ---- realtime, server -> app ----------------------------------------------------

/** Payload: Changed. The app refetches the scopes on screen; `ids` lets an open task page or card refetch only itself. */
export const CHANGED_CHANNEL = "changed";
export const CHANGE_SCOPES = ["inbox", "tasks", "config", "tree", "projects", "setup", "board", "queue"] as const;
export type ChangeScope = (typeof CHANGE_SCOPES)[number];
export type Changed = { scopes: ChangeScope[]; ids: string[]; live: Live; at: number };

// ---- shared output shapes --------------------------------------------------------

export type ProjectWithCounts = Project & { open: number; waiting: number };

export type Overview = {
	registry: Registry;
	counts: Counts;
	projects: ProjectWithCounts[];
	live: Live;
	/** Board URL for "Open in OB" links. null until configured. */
	boardUrl: string | null;
};

export type SetupStatus = {
	/** Which plugin settings hold a value. Values never leave the server. */
	settings: Record<"url" | "userToken" | "botToken" | "mainToken" | "orchToken", "set" | "missing">;
	board: "ready" | "missing" | "unreachable";
	schemas: Record<string, "registered" | "missing" | "outdated">;
	rules: "on" | "off";
	watchers: "on" | "off";
	notifier: "on" | "off";
	agents: "on" | "off";
	/** Off by default: the summarizer is the only model use the plugin adds. */
	summaries: "on" | "off";
	live: Live;
	/** What the user runs on each machine to add the `board` MCP entry. No token in it. */
	mcpCommand: string;
	import: { lastRun: number | null; ok: boolean | null; report: string | null };
};

export type MigrationReport = {
	dryRun: boolean;
	board: string;
	written: number;
	skipped: number;
	failed: { oldId: string; error: string }[];
	/** Count-by-count and field-by-field differences; empty means reconciled. */
	differences: string[];
	/** Absolute path of the full report on the server's machine. */
	reportPath: string;
};

// ---- inputs ----------------------------------------------------------------------

const id = z.string().min(1).max(64);
const clientId = z.string().min(8).max(64);
const threadId = z.string().regex(/^thr_[a-z0-9]+$/);
const modelChoice = z.object({
	providerId: z.string().min(1),
	model: z.string().min(1),
	reasoningLevel: z.string().nullable(),
});
const answerAction = z.enum(ANSWER_ACTIONS).exclude(["dismiss", "cancel"]);

export const answerInputSchema = z.object({
	/** An item, or a work task held without an item. */
	id,
	action: answerAction,
	option: z.number().int().min(0).max(7).optional(),
	text: z.string().max(10_000).optional(),
	/** Made once per click; the server derives OB idempotency ids `ui-<clientId>-<n>` from it. */
	clientId,
});
export type AnswerInput = z.infer<typeof answerInputSchema>;

const out = <T>() => z.custom<T>(() => true);

// ---- the contract ------------------------------------------------------------------

export const rpcContract = defineRpcContract({
	/** Everything the nav needs: registry, projects with counts, totals, live state. */
	overview: { input: z.null(), output: out<Overview>() },

	"inbox.list": {
		input: z.object({
			view: z.enum(["waiting", "answered"]),
			projectId: id.optional(),
			taskId: id.optional(),
		}),
		output: out<{ entries: InboxEntry[]; counts: Counts }>(),
	},
	/** Reply as the user (words plus bb.answer@1), then unblock. Validated against the item before any write. */
	"inbox.answer": { input: answerInputSchema, output: out<{ entry: InboxEntry }>() },
	"inbox.answerMany": {
		input: z.object({ answers: z.array(answerInputSchema).min(1).max(50) }),
		output: out<{ entries: InboxEntry[]; failed: { id: string; error: string }[] }>(),
	},
	/** Reply with the reason, then cancel the item. */
	"inbox.dismiss": {
		input: z.object({ id, reason: z.string().max(480).optional(), clientId }),
		output: out<{ entry: InboxEntry }>(),
	},
	"inbox.snooze": {
		input: z.object({ id, until: z.union([z.number().int().positive(), z.literal("change")]) }),
		output: out<{ entry: InboxEntry }>(),
	},
	"inbox.unsnooze": { input: z.object({ id }), output: out<{ entry: InboxEntry }>() },
	/**
	 * bb's secret form in the requesting thread, or the one still open there: the fallback for the
	 * Inbox input. Values never touch OB or the plugin.
	 */
	"inbox.requestSecret": {
		input: z.object({ id }),
		output: out<{ opened: ThreadId; form: Omit<SecretForm, "threadTitle"> }>(),
	},
	/**
	 * Fill in secrets: opens bb Tasks' masked input for a waiting secret item. Names, path, thread
	 * and machine come from the item. The answer carries a single-use nonce for this card only.
	 * When the thread has no workspace bb knows, bb's form in the thread opens instead (via "thread").
	 */
	"inbox.openSecretInput": {
		input: z.object({ id }),
		output: out<
			| { via: "inbox"; form: Omit<SecretForm, "threadTitle">; session: SecretInputSession }
			| { via: "thread"; opened: ThreadId; form: Omit<SecretForm, "threadTitle"> }
		>(),
	},
	/**
	 * Save on the Inbox input: the values, one per declared name, into the item's env file. Uses
	 * the nonce up. Shapes only here, so a validation issue never quotes a value: the server
	 * checks names and values with fixed messages.
	 */
	"inbox.saveSecretInput": {
		input: z.object({
			id,
			nonce: z.string().max(64),
			values: z.record(z.string().max(128), z.string().max(16 * 1024)),
		}),
		output: out<{ form: Omit<SecretForm, "threadTitle"> }>(),
	},
	/** Cancel on the Inbox input, or the card closing it. A nonce that isn't open changes nothing. */
	"inbox.cancelSecretInput": {
		input: z.object({ id, nonce: z.string().max(64) }),
		output: out<{ form: Omit<SecretForm, "threadTitle"> | null }>(),
	},
	/** For a failed delivery: the notifier handles that reply again, outside OB's queue. */
	"inbox.redeliver": { input: z.object({ replyId: id }), output: out<{ delivery: Delivery }>() },

	"tasks.list": {
		input: z.object({
			projectId: id.optional(),
			filter: z.enum(["all", "open", "waiting", "done"]).optional(),
			query: z.string().max(200).optional(),
		}),
		output: out<{ tasks: TaskSummary[]; total: number }>(),
	},
	"tasks.get": {
		input: z.union([z.object({ id }), z.object({ key: z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/) })]),
		output: out<TaskDetail>(),
	},
	/** The thread side panel ("Task" and "Inbox" tabs) for any bb thread. */
	"tasks.forThread": {
		input: z.object({ threadId }),
		output: out<{ role: ThreadRole; tasks: TaskSummary[]; items: Item[] }>(),
	},
	/** A reply on the task as the user; the notifier delivers it to the task's orchestrator. */
	"tasks.message": {
		input: z.object({ id, text: z.string().min(1).max(10_000), clientId }),
		output: out<{ task: TaskSummary }>(),
	},
	/** A reply with the reason, then cancel_task as the user. */
	"tasks.cancel": {
		input: z.object({ id, reason: z.string().max(480).optional(), clientId }),
		output: out<{ task: TaskSummary }>(),
	},
	"tasks.refreshSummary": { input: z.object({ id }), output: out<{ queued: boolean }>() },
	/** bb's thread rows: key, color, glyph and waiting count per thread on screen. */
	"tasks.rowBadges": {
		input: z.object({ threadIds: z.array(threadId).max(500) }),
		output: out<Record<string, RowBadge>>(),
	},

	/** Files and links an item or a work task points at. A task's come from its whole thread. */
	"materials.list": { input: z.object({ id }), output: out<{ materials: Material[] }>() },
	/** Messages bb holds in its queue for threads the board knows (Main, orchestrators, linked threads), oldest first. */
	"queue.list": { input: z.null(), output: out<{ waits: QueueWait[]; at: number }>() },

	"tree.get": { input: z.object({ projectId: id.optional() }), output: out<{ nodes: TreeNode[] }>() },

	/** The generic Board page: any channel and thread on the board, OB's primitives as they are. */
	"board.channels": { input: z.object({}), output: out<{ channels: BoardChannel[] }>() },
	"board.threads": {
		input: z.object({ channel: z.string().min(1).max(200), before: z.string().optional() }),
		output: out<{ rows: BoardRow[]; more: string | null }>(),
	},
	"board.thread": { input: z.object({ id }), output: out<{ root: BoardRow; replies: BoardRow[] }>() },
	"board.reply": {
		input: z.object({ re: id, text: z.string().min(1).max(10_000), clientId }),
		output: out<{ row: BoardRow }>(),
	},
	"board.react": {
		input: z.object({ id, emoji: z.string().min(1).max(40), on: z.boolean() }),
		output: out<{ row: BoardRow }>(),
	},
	"board.label": {
		input: z.object({
			id,
			set: z.record(z.string(), z.string()).optional(),
			unset: z.array(z.string()).optional(),
		}),
		output: out<{ row: BoardRow }>(),
	},

	"config.update": {
		input: z.object({ summaryModel: modelChoice.nullable().optional(), setupDone: z.boolean().optional() }),
		output: out<Config>(),
	},
	/** Only the user assigns Main, only here: bb/config is read-only to every bot. */
	"main.assign": { input: z.object({ threadId: threadId.nullable() }), output: out<Config>() },
	"main.create": { input: z.object({ projectId: id, model: modelChoice.optional() }), output: out<Config>() },
	"main.setModel": { input: z.object({ model: modelChoice.nullable() }), output: out<Config>() },
	/** A new full version of the standing orders. `after` is the version edited; a stale write fails. */
	"orders.post": {
		input: z.object({ text: z.string().min(1).max(10_000), after: id.nullable(), clientId }),
		output: out<Config>(),
	},
	/** Registers the project root if missing. `expectOrchestrator` makes the orch change conditional. */
	"projects.update": {
		input: z.object({
			projectId: id,
			prefix: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/).optional(),
			color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
			orchestrator: threadId.nullable().optional(),
			expectOrchestrator: threadId.nullable().optional(),
		}),
		output: out<Project>(),
	},
	"threads.candidates": {
		input: z.object({ query: z.string().max(200) }),
		output: out<{ threads: { id: ThreadId; title: string; project: string | null }[] }>(),
	},
	"providers.catalog": {
		input: z.null(),
		output: out<{ providers: { id: string; name: string; models: { id: string; reasoning: string[] }[] }[] }>(),
	},

	"setup.status": { input: z.null(), output: out<SetupStatus>() },
	/** Registers schemas and the config, orders and project roots. Idempotent. Rules stay off. */
	"setup.provision": { input: z.null(), output: out<SetupStatus>() },
	/** Migration from the old plugin's database copy. dryRun writes to the scratch board only. */
	"setup.import": {
		input: z.object({
			dryRun: z.boolean(),
			board: z.string().regex(/^[a-z0-9-]+$/).optional(),
			/** Absolute path, on the server's machine, of a copy of the old plugin's database. Never opened for writing. */
			db: z.string().min(1).max(4096).optional(),
		}),
		output: out<MigrationReport>(),
	},
	"setup.reconcile": {
		input: z.object({ board: z.string().regex(/^[a-z0-9-]+$/).optional(), db: z.string().min(1).max(4096).optional() }),
		output: out<MigrationReport>(),
	},
	"setup.switch": {
		input: z.object({
			rules: z.boolean().optional(),
			watchers: z.boolean().optional(),
			notifier: z.boolean().optional(),
			agents: z.boolean().optional(),
			summaries: z.boolean().optional(),
		}),
		output: out<SetupStatus>(),
	},
});

export type RpcContract = typeof rpcContract;

// ---- keyboard map ---------------------------------------------------------------

/**
 * Shared by the key handlers and the "?" overlay. Inbox, task list and Board
 * use the same motion keys. card: the focused inbox card; list: any list;
 * global: anywhere in the plugin.
 */
export const KEYS = [
	{ key: "g i", scope: "global", does: "Go to Inbox" },
	{ key: "g h", scope: "global", does: "Go Home (Main and the Inbox)" },
	{ key: "g t", scope: "global", does: "Go to the project's tasks" },
	{ key: "g b", scope: "global", does: "Go to the Board" },
	{ key: "g s", scope: "global", does: "Go to Setup" },
	{ key: "/", scope: "global", does: "Filter the list" },
	{ key: "?", scope: "global", does: "Show keys" },
	{ key: "j / k", scope: "list", does: "Next / previous row" },
	{ key: "enter", scope: "list", does: "Open the task, thread or card" },
	{ key: "o", scope: "list", does: "Open the linked bb thread" },
	{ key: "v", scope: "list", does: "Switch list and board view" },
	{ key: "1-8", scope: "card", does: "Pick option n" },
	{ key: "p", scope: "card", does: "Take the filer's pick" },
	{ key: "a / shift+a", scope: "card", does: "Approve / deny" },
	{ key: "d", scope: "card", does: "Done (asks for the output when the item needs it)" },
	{ key: "l", scope: "card", does: "Looks good" },
	{ key: "r", scope: "card", does: "Reply in words" },
	{ key: "e", scope: "card", does: "Ask an agent to do it (when allowed)" },
	{ key: "c", scope: "card", does: "Copy the focused step's value or command" },
	{ key: "s / shift+s", scope: "card", does: "Snooze until tomorrow 9:00 / until it changes" },
	{ key: "x", scope: "card", does: "Dismiss (asks why)" },
	{ key: "u", scope: "card", does: "Undo, during the 4 s before an answer is sent" },
	// Added by the app (additive): keys for the rest of the surfaces.
	{ key: "g a", scope: "global", does: "Go to answered items" },
	{ key: "g r", scope: "global", does: "Go to the thread tree" },
	{ key: "g o", scope: "global", does: "Go to the standing orders" },
	{ key: "esc", scope: "global", does: "Close the open box or overlay" },
	{ key: "mod+enter", scope: "global", does: "Send what you typed" },
	{ key: "t", scope: "list", does: "Open the selected thread's task (thread tree)" },
	{ key: "shift+j / shift+k", scope: "card", does: "Next / previous step (the one c copies)" },
	{ key: "t", scope: "card", does: "Retry the failed thread" },
	{ key: "n", scope: "card", does: "Fill in secrets: open bb's secret form" },
	{ key: "o", scope: "card", does: "Open the secret form's thread" },
	{ key: "shift+r", scope: "card", does: "Send again, after a failed delivery" },
	{ key: "m", scope: "task", does: "Message the task's orchestrator" },
	{ key: "p", scope: "task", does: "Show or hide the original prompt" },
	{ key: "shift+s", scope: "task", does: "Refresh the summary" },
	{ key: "shift+x", scope: "task", does: "Cancel the task (asks why)" },
	{ key: "r", scope: "board", does: "Reply to the open thread" },
	{ key: "e", scope: "board", does: "React to the selected message (also on the task page)" },
	{ key: "l", scope: "board", does: "Label the selected message (also on the task page)" },
	{ key: "backspace", scope: "board", does: "Back to the channel or channel list" },
	{ key: "e", scope: "orders", does: "Edit the standing orders as a new version" },
] as const;

/** How long the app holds an answer before it calls inbox.answer. */
export const UNDO_MS = 4000;
