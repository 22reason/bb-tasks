// The plugin's running state: settings, the board connection and what hangs off it. One board
// at a time. A change to the URL, board or tokens reconnects; a switch applies in place.
//
// bb's events have no unsubscribe, so they are registered once here and handed through a bus
// to whichever BbSide is current.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
	CHANGED_CHANNEL,
	type Changed,
	type ChangeScope,
	type MigrationReport,
	type SetupStatus,
} from "../shared/contract";
import type { Live, ThreadId } from "../shared/model";
import { registerAgents } from "./agents";
import { BbSide, Summarizer, summaryTargets, ThreadCache } from "./bbside";
import { MachineDirectory } from "./machines";
import { Board, UserError } from "./board/board";
import { type Identity, isObError, ObClient, ObError, UI_LIMITS } from "./board/client";
import { PROFILE } from "./board/vocab";
import { apply, plan, readLegacy, reconcile, writeReport } from "./migrate";
import { type SinceReport, since } from "./since";
import { bbSender, Notifier } from "./notify";
import { type Dispatched, QueueTracker, type QueueRow, taskForWait } from "./queue";
import { QUEUE_LABEL, queueStopText } from "../shared/queue";
import {
	defineSettings,
	MCP_COMMAND,
	ready,
	registerSchemas,
	rulesOn,
	schemaStatus,
	setRules,
	type Settings,
	type SettingsHandle,
	SWITCHES,
	type Switch,
} from "./setup";

const EVENTS = [
	"thread.created",
	"thread.active",
	"thread.idle",
	"thread.failed",
	"turn.failed",
	"interaction.pending",
	"thread.archived",
	"thread.deleted",
	"message.queued",
	"message.dispatched",
	"message.cancelled",
	"experimental_thread.events",
] as const;

class Bus {
	private readonly handlers = new Map<string, Set<(e: unknown) => unknown>>();
	on(name: string, fn: (e: never) => unknown) {
		let set = this.handlers.get(name);
		if (!set) this.handlers.set(name, (set = new Set()));
		set.add(fn as (e: unknown) => unknown);
		return () => set!.delete(fn as (e: unknown) => unknown);
	}
	async emit(name: string, e: unknown) {
		for (const fn of [...(this.handlers.get(name) ?? [])]) await fn(e);
	}
}

type Connection = {
	settings: string;
	client: ObClient;
	board: Board;
	bbside: BbSide;
	summarizer: Summarizer;
	notifier: Notifier;
	off: (() => void)[];
	abort: AbortController;
};

/** How long after a failed connect bb Tasks tries again. */
export const CONNECT_RETRY = 30_000;
/** How long a Setup switch waits on the connection before it answers. */
const SETTLE_WAIT = 15_000;

/** A failure that passes on its own: the network, a 429, a 5xx. Not a token or a missing board. */
const passing = (error: unknown) =>
	!(error instanceof ObError) || error.status === 0 || error.status === 429 || error.status >= 500;

export type ImportState = { lastRun: number | null; ok: boolean | null; report: string | null };
const IMPORT_KEY = "import";

export class Runtime {
	readonly threads = new ThreadCache();
	readonly machines: MachineDirectory;
	private machinesTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly bus = new Bus();
	private readonly handle: SettingsHandle;
	private s: Settings = {
		board: "bb",
		rules: false,
		watchers: false,
		notifier: false,
		agents: false,
		summaries: false,
	};
	private conn: Connection | null = null;
	private connecting: Promise<void> | null = null;
	/** Board.open in progress: aborted by dispose() or new connection settings. */
	private opening: { abort: AbortController; key: string } | null = null;
	/** The next try after a connect that failed on the network or a 5xx. */
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private failure: string | null = null;
	private applied: Record<Switch, boolean> = {
		rules: false,
		watchers: false,
		notifier: false,
		agents: false,
		summaries: false,
	};
	/** Main and the orchestrators as of the last check: their env changes when this does. */
	private roleThreads = new Set<ThreadId>();
	private readonly refreshOnIdle = new Set<ThreadId>();
	private pendingThreads = new Set<ThreadId>();
	private publishTimer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;

	readonly queue: QueueTracker;

	constructor(
		readonly bb: BbPluginApi,
		handle?: SettingsHandle,
	) {
		this.handle = handle ?? defineSettings(bb);
		this.machines = new MachineDirectory(bb, this.threads, (m, e) => this.log(m, e));
		this.queue = new QueueTracker({
			list: async () => (await this.bb.sdk.threads.queue.list()) as unknown as QueueRow[],
			now: () => Date.now(),
			record: (d) => this.recordQueueStop(d),
			changed: (threads) => this.queueChanged(threads),
			log: (m, e) => this.log(m, e),
		});
	}

	log(message: string, error?: unknown) {
		this.bb.log.warn(
			JSON.stringify({ message, ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}) }),
		);
	}

	async start(): Promise<void> {
		for (const name of EVENTS)
			this.bb.events.on(
				name as never,
				(async (e: unknown) => {
					try {
						await this.bus.emit(name, e);
					} catch (error) {
						this.log(`bb Tasks: ${name} handler failed`, error);
					}
				}) as never,
			);
		this.bus.on("thread.idle", ({ thread }: { thread: { id: string } }) => this.idle(thread.id));
		this.bus.on("message.queued", ({ entry }: { entry: QueueRow }) => this.queue.queued(entry));
		this.bus.on("message.dispatched", ({ entry }: { entry: QueueRow }) =>
			this.queue.dispatched(entry).catch((e) => this.log("bb Tasks: could not record a queue wait", e)),
		);
		this.bus.on("message.cancelled", ({ entry }: { entry: QueueRow }) => this.queue.cancelled(entry));
		// bb drops an archived or deleted thread's queue without message.cancelled.
		this.bus.on("thread.archived", ({ thread }: { thread: { id: string } }) => this.queue.dropThread(thread.id));
		this.bus.on("thread.deleted", ({ thread }: { thread: { id: string } }) => this.queue.dropThread(thread.id));
		void this.queue.load();
		this.threads.onChange = (thread) => this.threadChanged(thread);
		this.machines.onChange = () => this.machinesChanged();
		void this.machines.refresh();
		registerAgents(this.bb, {
			projection: () => this.conn?.board.p ?? null,
			enabled: () => this.s.agents,
			env: () =>
				this.conn
					? {
							url: this.conn.client.boardUrl,
							mcpUrl: this.conn.client.mcpUrl,
							mainToken: this.s.mainToken ?? null,
							orchToken: this.s.orchToken ?? null,
						}
					: null,
		});
		this.s = (await this.handle.get()) as Settings;
		this.handle.onChange((next) => {
			this.s = next as Settings;
			if (this.opening && this.opening.key !== this.key(this.s))
				this.opening.abort.abort(new Error("the connection settings changed"));
			void this.settle().catch((e) => this.log("bb Tasks: settings change failed", e));
		});
		this.bb.onDispose(() => this.dispose());
		// Not awaited: bb's startup doesn't wait on OB. Until the board opens, the live state reads
		// "retrying" and the RPCs that need the board say OB isn't reachable yet.
		void this.settle().catch((e) => this.log("bb Tasks: could not reach OB", e));
	}

	async dispose() {
		this.disposed = true;
		this.queue.dispose();
		if (this.publishTimer) clearTimeout(this.publishTimer);
		if (this.machinesTimer) clearTimeout(this.machinesTimer);
		this.clearRetry();
		this.opening?.abort.abort(new Error("bb Tasks stopped"));
		await this.disconnect();
	}

	private clearRetry() {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	/** Another settle() in CONNECT_RETRY, while the settings stay the same. */
	private retryLater() {
		if (this.disposed) return;
		this.clearRetry();
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			void this.settle().catch((e) => this.log("bb Tasks: could not reach OB", e));
		}, CONNECT_RETRY);
		this.retryTimer.unref?.();
	}

	// ---- connection ----------------------------------------------------------------------------

	private key(s: Settings) {
		return JSON.stringify([s.url, s.board, s.userToken, s.botToken, s.mainToken, s.orchToken]);
	}

	/** settle(), waited on for at most `ms`; errors after that are logged. */
	private async settleFor(ms: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = this.settle();
		const late = new Promise<"late">((r) => {
			timer = setTimeout(() => r("late"), ms);
		});
		try {
			if ((await Promise.race([done, late])) === "late")
				void done.catch((e) => this.log("bb Tasks: could not reach OB", e));
		} finally {
			clearTimeout(timer);
		}
	}

	/** Brings the connection and the switches in line with the settings. Serialized. */
	settle(): Promise<void> {
		const run = async () => {
			if (this.disposed) return;
			this.clearRetry();
			const s = this.s;
			if (!ready(s)) {
				await this.disconnect();
				return;
			}
			if (this.conn && this.conn.settings !== this.key(s)) await this.disconnect();
			if (!this.conn) await this.connect(s);
			await this.applySwitches();
		};
		const next = (this.connecting ?? Promise.resolve()).catch(() => {}).then(run);
		this.connecting = next;
		return next;
	}

	private async connect(s: Settings & { url: string; userToken: string; botToken: string }) {
		const abort = new AbortController();
		// Aborted by disconnect() once open: every call the connection still has in flight ends.
		const client = new ObClient({ url: s.url, board: s.board || "bb", log: (m) => this.log(m), signal: abort.signal });
		this.opening = { abort, key: this.key(s) };
		this.publish(["setup"], []);
		let board: Board;
		try {
			board = await Board.open({
				client,
				tokens: { user: s.userToken, bot: s.botToken, main: s.mainToken ?? null, orch: s.orchToken ?? null },
				threads: this.threads,
				machines: this.machines,
				log: (m) => this.log(m),
			});
		} catch (error) {
			this.failure = error instanceof Error ? error.message : String(error);
			// OB down or a gateway failing: try again later. A wrong token or a missing board waits
			// for Setup.
			if (!abort.signal.aborted && passing(error)) this.retryLater();
			this.publish(["setup", "inbox", "tasks", "config", "tree", "projects"], []);
			throw error;
		} finally {
			if (this.opening?.abort === abort) this.opening = null;
		}
		this.failure = null;
		const summarizer = new Summarizer(this.bb, board, this.threads, () => this.s.summaries);
		const notifier = new Notifier(
			board,
			bbSender(this.bb, (t) => this.threads.glyph(t)),
			(m) => this.log(m),
		);
		const relay = Object.create(this.bb, {
			events: { value: { on: (name: string, fn: (e: never) => unknown) => offs.push(this.bus.on(name, fn)) } },
		});
		const offs: (() => void)[] = [];
		const bbside = new BbSide(
			relay as BbPluginApi,
			board,
			this.threads,
			summarizer,
			(id, status) => void notifier.onQueued(id, status),
		);
		bbside.register();
		offs.push(
			board.onChange((c) => {
				// A link, Main or an orchestrator changing decides which waits the UI may show.
				const queueToo =
					this.queue.size > 0 && c.scopes.some((x) => x === "tasks" || x === "config" || x === "projects");
				this.publish(queueToo ? [...c.scopes, "queue"] : c.scopes, c.ids, c.live);
				if (c.scopes.includes("config") || c.scopes.includes("projects")) this.checkRoles();
				for (const id of summaryTargets(board, c)) summarizer.schedule(id);
			}),
		);
		this.conn = { settings: this.key(s), client, board, bbside, summarizer, notifier, off: offs, abort };
		this.applied = {
			rules: this.applied.rules,
			watchers: false,
			notifier: false,
			agents: this.applied.agents,
			summaries: this.applied.summaries,
		};
		this.roleThreads = this.currentRoles();
		await bbside.reconcile().catch((e) => this.log("bb Tasks: thread reconcile failed", e));
		// queue too: waits read as none until the board opens, so the UI fetched an empty list.
		this.publish(["setup", "inbox", "tasks", "config", "tree", "projects", "queue"], []);
	}

	private async disconnect() {
		const c = this.conn;
		if (!c) return;
		this.conn = null;
		for (const off of c.off) off();
		await c.notifier.stop();
		c.summarizer.dispose();
		c.bbside.dispose();
		c.board.close();
		c.abort.abort(new Error("bb Tasks disconnected"));
		this.applied.watchers = false;
		this.applied.notifier = false;
		this.publish(["setup", "inbox", "tasks", "config", "tree", "projects", "queue"], []);
	}

	/** Each switch as the settings say, applied once per change. */
	private async applySwitches() {
		const c = this.conn;
		if (!c) return;
		const s = this.s;
		const user: Identity = { token: c.board.tokens.user };
		if (s.rules !== this.applied.rules) {
			await setRules(c.client, user, s.rules);
			this.applied.rules = s.rules;
		}
		if (s.watchers !== this.applied.watchers) {
			if (s.watchers) await c.notifier.register();
			else await c.notifier.unregister();
			this.applied.watchers = s.watchers;
		}
		if (s.notifier !== this.applied.notifier) {
			if (s.notifier) c.notifier.start();
			else await c.notifier.stop();
			this.applied.notifier = s.notifier;
		}
		if (s.agents !== this.applied.agents) {
			this.applied.agents = s.agents;
			// The env and instructions are read at session start.
			for (const t of this.currentRoles()) await this.refreshSession(t);
		}
		this.publish(["setup"], []);
	}

	// ---- role threads ---------------------------------------------------------------------------

	private currentRoles(): Set<ThreadId> {
		const p = this.conn?.board.p;
		const out = new Set<ThreadId>();
		if (!p) return out;
		const main = p.configView().main;
		if (main) out.add(main);
		for (const x of p.projects()) if (x.orchestrator) out.add(x.orchestrator);
		return out;
	}

	/** A thread that became or stopped being Main or an orchestrator gets a fresh session. */
	private checkRoles() {
		const now = this.currentRoles();
		const changed = [...now]
			.filter((t) => !this.roleThreads.has(t))
			.concat([...this.roleThreads].filter((t) => !now.has(t)));
		this.roleThreads = now;
		if (!this.s.agents) return;
		for (const t of changed) void this.refreshSession(t);
	}

	async refreshSession(threadId: ThreadId) {
		try {
			const glyph = this.threads.glyph(threadId);
			if (glyph === "working" || glyph === "needs") {
				this.refreshOnIdle.add(threadId);
				return;
			}
			await this.bb.sdk.threads.stop({ threadId });
		} catch (error) {
			this.log(`bb Tasks: could not refresh the session of ${threadId}`, error);
		}
	}

	private async idle(threadId: ThreadId) {
		if (!this.refreshOnIdle.delete(threadId)) return;
		await this.refreshSession(threadId);
	}

	// ---- realtime --------------------------------------------------------------------------------

	private pending: { scopes: Set<ChangeScope>; ids: Set<string> } = { scopes: new Set(), ids: new Set() };

	publish(scopes: ChangeScope[], ids: string[], live: Live = this.live()) {
		const payload: Changed = { scopes, ids, live, at: Date.now() };
		try {
			this.bb.realtime.publish(CHANGED_CHANNEL, payload);
		} catch (error) {
			this.log("bb Tasks: publish failed", error);
		}
	}

	/** Thread glyphs change often; one publish per 300 ms with the tasks they touch. */
	private threadChanged(thread: ThreadId) {
		this.pendingThreads.add(thread);
		if (this.publishTimer) return;
		this.publishTimer = setTimeout(() => {
			this.publishTimer = null;
			const threads = [...this.pendingThreads];
			this.pendingThreads.clear();
			const p = this.conn?.board.p;
			const ids = p ? threads.flatMap((t) => [...(p.byThread.get(t) ?? [])]) : [];
			this.publish(["tasks", "tree", "inbox"], ids);
		}, 300);
		this.publishTimer.unref?.();
	}

	/** A machine came to be known: materials name it now. One publish per second at most. */
	private machinesChanged() {
		if (this.machinesTimer || this.disposed) return;
		this.machinesTimer = setTimeout(() => {
			this.machinesTimer = null;
			this.publish(["inbox", "tasks"], []);
		}, 1000);
		this.machinesTimer.unref?.();
	}

	// ---- bb's queue -------------------------------------------------------------------------------

	/** The waits the UI shows: on Main, the orchestrators and every thread linked to a task. */
	queueWaits() {
		const p = this.conn?.board.p;
		if (!p) return [];
		const known = new Set<ThreadId>([...p.byThread.keys(), ...this.currentRoles()]);
		return this.queue.waits(known).map((w) => ({
			...w,
			threadTitle: this.threads.title(w.thread),
			fromTitle: w.from ? this.threads.title(w.from) : null,
		}));
	}

	private queueChanged(threads: ThreadId[]) {
		const p = this.conn?.board.p;
		const ids = p ? threads.flatMap((t) => [...(p.byThread.get(t) ?? [])]) : [];
		this.publish(["queue"], ids);
	}

	/** A host-full or busy-turn wait ended: a `queue` outcome on the task it belongs to. */
	private async recordQueueStop(d: Dispatched) {
		const c = this.conn;
		if (!c) return;
		const p = c.board.p;
		const taskOf = (t: ThreadId) => {
			const role = p.roleOf(t);
			return role === "worker" || role === "owner" ? (c.bbside.managed(t)?.task ?? null) : null;
		};
		const task = taskForWait(d, taskOf);
		if (!task) return;
		const last = [...d.reasons].reverse().find((r) => r.is === "host_full" || r.is === "busy_turn") ?? d.reasons.at(-1)!;
		await c.board.queueOutcome(task, {
			queuedMessageId: d.id,
			thread: d.thread,
			text: queueStopText(d),
			labels: {
				[QUEUE_LABEL.reason]: last.is,
				[QUEUE_LABEL.at]: new Date(d.queuedAt).toISOString(),
				[QUEUE_LABEL.accepted]: new Date(d.acceptedAt).toISOString(),
				...(d.from ? { [QUEUE_LABEL.from]: d.from } : {}),
			},
		});
	}

	// ---- accessors ---------------------------------------------------------------------------------

	get settings(): Settings {
		return this.s;
	}
	get board(): Board {
		if (!this.conn) {
			if (!ready(this.s)) throw new UserError("Set the OB URL and tokens in Setup first.");
			if (this.opening || this.retryTimer)
				throw new UserError(
					`OB isn't reachable yet, bb Tasks keeps trying${this.failure ? ` (${this.failure})` : ""}.`,
				);
			throw new UserError(`OB isn't reachable${this.failure ? `: ${this.failure}` : ""}.`);
		}
		return this.conn.board;
	}
	get maybeBoard(): Board | null {
		return this.conn?.board ?? null;
	}
	get client(): ObClient | null {
		return this.conn?.client ?? null;
	}
	get bbside(): BbSide {
		const b = this.conn?.bbside;
		if (!b) throw new UserError("OB isn't connected.");
		return b;
	}
	get summarizer(): Summarizer | null {
		return this.conn?.summarizer ?? null;
	}
	get notifier(): Notifier | null {
		return this.conn?.notifier ?? null;
	}
	live(): Live {
		if (!ready(this.s)) return "unconfigured";
		if (this.conn) return this.conn.board.live;
		return this.opening || this.retryTimer ? "retrying" : "offline";
	}
	boardUrl(): string | null {
		return this.conn?.client.boardUrl ?? null;
	}

	// ---- setup ---------------------------------------------------------------------------------------

	private baseClient(): ObClient {
		if (!ready(this.s)) throw new UserError("Set the OB URL, your token and the plugin's token in Setup first.");
		return this.conn?.client ?? new ObClient({ url: this.s.url, board: this.s.board || "bb", log: (m) => this.log(m) });
	}

	async status(): Promise<SetupStatus> {
		const s = this.s;
		const settings = Object.fromEntries(
			(["url", "userToken", "botToken", "mainToken", "orchToken"] as const).map((k) => [k, s[k] ? "set" : "missing"]),
		) as SetupStatus["settings"];
		let board: SetupStatus["board"] = "missing";
		let schemas: SetupStatus["schemas"] = {};
		let rules: SetupStatus["rules"] = "off";
		if (ready(s)) {
			// Setup polls this: the UI's limits, not three minutes per read.
			const client = this.baseClient().scoped(UI_LIMITS);
			const user = { token: s.userToken };
			try {
				// Setup shows "unreachable" now rather than after three minutes of retries.
				await client.me(user, { retry: false });
				board = this.conn ? "ready" : "missing";
				schemas = await schemaStatus(client, user);
				rules = (await rulesOn(client, user)) ? "on" : "off";
			} catch (error) {
				// A reachable OB without the board yet: Setup offers to provision it.
				board = isObError(error, "board_not_found") ? "missing" : "unreachable";
			}
		}
		const onoff = (b: boolean) => (b ? "on" : "off") as "on" | "off";
		return {
			settings,
			board,
			schemas,
			rules,
			watchers: onoff(s.watchers),
			notifier: onoff(s.notifier && !!this.notifier?.active),
			agents: onoff(s.agents),
			summaries: onoff(s.summaries),
			live: this.live(),
			mcpCommand: MCP_COMMAND,
			import: await this.importState(),
		};
	}

	/** The board, schemas, numbering, config and orders roots, and a registry root per bb project. Idempotent. */
	async provision(): Promise<SetupStatus> {
		const client = this.baseClient();
		const user = { token: this.s.userToken! };
		await client.createBoard(user, client.board);
		await registerSchemas(client, user);
		await setRules(client, user, this.s.rules);
		this.applied.rules = this.s.rules;
		await this.settle();
		const board = this.board;
		await board.setConfig({});
		await board.ordersRoot();
		const projects = (await this.bb.sdk.projects.list({})) as unknown as { id: string; name: string; kind?: string }[];
		for (const p of projects) if (p.kind !== "personal") await board.ensureProject(p.id, p.name);
		this.publish(["setup", "config", "projects"], []);
		return this.status();
	}

	async switch(patch: Partial<Record<Switch, boolean>>): Promise<SetupStatus> {
		const values = Object.fromEntries(SWITCHES.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]!]));
		if ((patch.watchers || patch.notifier || patch.rules) && !ready(this.s)) throw new UserError("Connect OB first.");
		if (patch.agents && (!this.s.mainToken || !this.s.orchToken))
			throw new UserError("Set Main's and the orchestrators' tokens first.");
		this.s = (await this.handle.experimental_set(values)) as Settings;
		// A connect still retrying goes on after the answer: Setup shows it as retrying.
		await this.settleFor(SETTLE_WAIT);
		return this.status();
	}

	async importState(): Promise<ImportState> {
		return (
			(await this.bb.storage.kv.get<ImportState>(IMPORT_KEY).catch(() => undefined)) ?? {
				lastRun: null,
				ok: null,
				report: null,
			}
		);
	}

	/**
	 * The migration. A dry run writes the same records to a scratch board, `<board>-dryrun`
	 * unless named, and reconciles there; the real one needs the inbox rules off.
	 */
	async migrate(input: {
		db: string;
		board?: string;
		dryRun: boolean;
		reconcileOnly?: boolean;
	}): Promise<MigrationReport> {
		const s = this.s;
		if (!ready(s)) throw new UserError("Set the OB URL and tokens first.");
		const base = this.baseClient();
		const name = input.board ?? (input.dryRun ? `${base.board}-dryrun` : base.board);
		const client = base.withBoard(name);
		const user = { token: s.userToken };
		const legacy = await readLegacy(input.db);
		let written = 0;
		let skipped = 0;
		let failed: MigrationReport["failed"] = [];
		let problems: string[] = [];
		if (!input.reconcileOnly) {
			await client.createBoard(user, name);
			const p = plan(legacy);
			problems = p.problems;
			const r = await apply(
				client,
				{ user: s.userToken, bot: s.botToken, main: s.mainToken ?? null, orch: s.orchToken ?? null },
				p,
			);
			({ written, skipped, failed } = r);
		}
		const rec = await reconcile(client, { token: s.botToken, profile: PROFILE.bb }, legacy);
		const at = Date.now();
		const reportPath = writeReport(`${input.db}.${input.reconcileOnly ? "reconcile" : "import"}-${name}-${at}.json`, {
			board: name,
			dryRun: input.dryRun,
			written,
			skipped,
			failed,
			problems,
			counts: rec.counts,
			differences: rec.differences,
		});
		const report: MigrationReport = {
			dryRun: input.dryRun,
			board: name,
			written,
			skipped,
			failed,
			differences: rec.differences,
			reportPath,
		};
		await this.bb.storage.kv
			.set(IMPORT_KEY, {
				lastRun: at,
				ok: failed.length === 0 && rec.differences.length === 0,
				report: reportPath,
			} satisfies ImportState)
			.catch(() => {});
		this.publish(["setup"], []);
		return report;
	}

	// ---- rollback ------------------------------------------------------------------------------

	/** The board, read only: the connected one when it's the same board, else a snapshot of it. */
	private async readBoard<T>(name: string | undefined, fn: (board: Board) => Promise<T>): Promise<T> {
		const s = this.s;
		if (!ready(s)) throw new UserError("Set the OB URL and tokens first.");
		const base = this.baseClient();
		const target = name || base.board;
		const open = this.conn?.board;
		if (open && open.client.board === target) return fn(open);
		const board = await Board.open({
			client: base.withBoard(target),
			tokens: { user: s.userToken, bot: s.botToken, main: s.mainToken ?? null, orch: s.orchToken ?? null },
			threads: this.threads,
			live: false,
			log: (m) => this.log(m),
		});
		try {
			return await fn(board);
		} finally {
			board.close();
		}
	}

	/** OB's head cursor now, which a cutover records for a rollback. */
	async cursor(input: { board?: string }): Promise<{ board: string; cursor: string }> {
		const s = this.s;
		if (!ready(s)) throw new UserError("Set the OB URL and tokens first.");
		const client = input.board ? this.baseClient().withBoard(input.board) : this.baseClient();
		return { board: client.board, cursor: await client.head({ token: s.botToken, profile: PROFILE.bb }) };
	}

	/** Everything OB received after `cursor` that the old plugin would need filed again. */
	async since(input: { board?: string; cursor: string }): Promise<SinceReport> {
		try {
			return await this.readBoard(input.board, (board) => since(board, input.cursor));
		} catch (error) {
			if (isObError(error, "invalid_cursor")) throw new UserError(`--cursor: ${(error as Error).message}`);
			throw error;
		}
	}
}
