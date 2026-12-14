// A typed client for open-board's HTTP protocol: the Board routes the plugin uses, the SSE
// event feed with resume by cursor, registered watchers, and OB's /_ob extensions (ADR 0001,
// R1 to R3). Never puts a token in an error or a log line: errors carry the method, the path
// and OB's own error body.
//
// Retries. A network failure (DNS gone for minutes, a reset connection, "fetch failed"), 429,
// 502, 503 and 504 are retried with backoff for up to `retryFor` (3 minutes) per call; any
// other 5xx gets `tries` tries. Every write is safe to send again:
//   - posts, task creates and batches carry an idempotency id (OB answers the first write);
//   - a claim always carries a token (a retry answers the claim it already made);
//   - labels without `if`, edits, reactions, needs, unblock, reopen, watchers, schemas, rules
//     and boards are idempotent on OB;
//   - complete, fail, block, cancel, a label write with `if` and an ack can't be repeated: when
//     an earlier try may have landed and the retry gets OB's conflict, the call reads the state
//     back and answers success when it is what the write asked for (`landed`).
//
// `scoped` gives a caller its own limits: the notifier and the UI retry for seconds, not
// minutes, with a `callTimeout` that also ends a fetch that hangs, and the notifier's stop
// signal aborts its calls and their waits.

import { randomBytes } from "node:crypto";
import type { WireEvent, WireMessage, WireSummary } from "./vocab";

/** Who makes a call: a bearer token and an optional profile (x-board-profile). */
export type Identity = { token: string; profile?: string | null };

export class ObError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly extra: { hint?: string; path?: string; schema?: string; rule?: unknown } = {},
	) {
		super(message);
		this.name = "ObError";
	}
	get hint() {
		return this.extra.hint ?? null;
	}
	get path() {
		return this.extra.path ?? null;
	}
}

export const isObError = (e: unknown, ...codes: string[]): e is ObError =>
	e instanceof ObError && (codes.length === 0 || codes.includes(e.code));

type Query = Record<string, string | number | boolean | string[] | undefined | null>;

export type ClientOptions = {
	/** OB origin, `https://ob.example.com`. */
	url: string;
	board: string;
	fetch?: typeof fetch;
	/** Tries per call for a 5xx other than 502, 503 and 504, the first included. */
	tries?: number;
	/** How long one call keeps retrying network failures, 429, 502, 503 and 504. */
	retryFor?: number;
	/** The most one call takes, tries, waits and a hung fetch included. None by default. */
	callTimeout?: number;
	/** Aborts every call and every wait between tries. */
	signal?: AbortSignal;
	log?: (message: string) => void;
	/** For tests: the clock and the wait between tries. */
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** Answered with backoff for up to `retryFor`. 502 to 504 come from a gateway: the write may have landed. */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
export const RETRY_FOR = 180_000;
/**
 * The UI's writes: an answer is two calls, so it ends in under 30 s, before bb gives up on the
 * RPC. A retry from the UI reuses its client id, and OB answers the first write.
 */
export const UI_LIMITS = { retryFor: 8_000, callTimeout: 12_000 } as const;
/** The notifier's calls: OB hands an unacked match out again, so a short try is enough. */
export const NOTIFY_LIMITS = { retryFor: 10_000, callTimeout: 15_000 } as const;

export type MatchView = {
	id: string;
	watcher: string;
	thread: string;
	lease: string;
	attempt: number;
	event: WireEvent;
};

export type FollowState = "live" | "catching_up" | "retrying";
export type Follow = {
	stop(): void;
	/** Drops the connection; it reconnects from the last cursor. For tests and the stale-feed backstop. */
	reconnect(): void;
	readonly cursor: string;
};

export type TaskBody = {
	channel: string;
	text: string;
	labels?: Record<string, string>;
	id?: string;
	needs?: string[];
	for?: string | null;
	hold?: { kind: string; reason: string };
};

export type RuleRoot = { task?: "any" | "task" | "held"; blocks?: string[]; number?: boolean };
export type Rule = { channel: string; root: RuleRoot };

export type SchemaDef = { name: string; version: number; description?: string; schema: Record<string, unknown> };
export type SchemaView = {
	id: string;
	name: string;
	version: number;
	description: string | null;
	schema: Record<string, unknown>;
	builtIn: boolean;
	by: string | null;
	at: string | null;
};
/** OB fills a rule's root: `blocks` and `number` are always there. */
export type RuleView = { channel: string; root: Required<RuleRoot>; by: string; at: string };
/** `url` is null for a pull watcher, which is all bb Tasks registers. */
export type WatcherView = { owner: string; url: string | null; watch: Record<string, { tail: string }>; hash: string };

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(signal.reason);
			},
			{ once: true },
		);
	});

/** A failure below HTTP, with its cause's code: "fetch failed (ENOTFOUND)". */
function networkError(method: string, path: string, error: unknown): ObError {
	const e = error as { message?: string; cause?: { code?: string; message?: string } } | null;
	const code = e?.cause?.code ?? (e as { code?: string } | null)?.code;
	const message = e?.message ?? String(error);
	return new ObError(
		0,
		"network",
		`${method} ${path}: ${message}${code && !message.includes(code) ? ` (${code})` : ""}`,
	);
}

export class ObClient {
	readonly origin: string;
	readonly board: string;
	private readonly fetcher: typeof fetch;
	private readonly tries: number;
	private readonly retryFor: number;
	private readonly callTimeout: number | null;
	private readonly signal: AbortSignal | null;
	private readonly log: (message: string) => void;
	private readonly now: () => number;
	private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
	private readonly opts: ClientOptions;

	constructor(opts: ClientOptions) {
		this.opts = opts;
		this.origin = opts.url.replace(/\/+$/, "");
		this.board = opts.board;
		this.fetcher = opts.fetch ?? fetch;
		this.tries = opts.tries ?? 3;
		this.retryFor = opts.retryFor ?? RETRY_FOR;
		this.callTimeout = opts.callTimeout ?? null;
		this.signal = opts.signal ?? null;
		this.log = opts.log ?? (() => {});
		this.now = opts.now ?? Date.now;
		this.wait = opts.sleep ?? sleep;
	}

	/** What vb's BOARD_URL holds: the board's API root. */
	get boardUrl() {
		return this.board === "general" ? `${this.origin}/api/board` : `${this.origin}/api/boards/${this.board}`;
	}
	get mcpUrl() {
		return this.board === "general" ? `${this.origin}/mcp` : `${this.origin}/mcp/${this.board}`;
	}
	withBoard(board: string): ObClient {
		return new ObClient({ ...this.opts, url: this.origin, board });
	}
	/** The same board with other limits. */
	scoped(limits: Pick<ClientOptions, "retryFor" | "callTimeout" | "signal">): ObClient {
		return new ObClient({ ...this.opts, ...limits });
	}

	// ---- core ----------------------------------------------------------------------------------

	private url(path: string, query?: Query, admin = false): string {
		const u = new URL(admin ? `${this.origin}${path}` : `${this.boardUrl}${path}`);
		for (const [k, v] of Object.entries(query ?? {})) {
			if (v === undefined || v === null) continue;
			if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, x);
			else u.searchParams.set(k, String(v));
		}
		return u.toString();
	}

	private headers(who: Identity, json: boolean): Record<string, string> {
		const h: Record<string, string> = { authorization: `Bearer ${who.token}`, accept: "application/json" };
		if (who.profile) h["x-board-profile"] = who.profile;
		if (json) h["content-type"] = "application/json";
		return h;
	}

	/**
	 * One request. `retry: false` sends it once (the notifier's long poll backs off itself).
	 * `landed` answers a conflict that a retry gets when an earlier try may have gone through.
	 */
	async call<T>(
		who: Identity,
		method: "GET" | "POST",
		path: string,
		opts: {
			query?: Query;
			body?: unknown;
			admin?: boolean;
			signal?: AbortSignal;
			retry?: boolean;
			landed?: (error: ObError) => Promise<T | null>;
		} = {},
	): Promise<T> {
		const budget = opts.retry === false ? 0 : this.retryFor;
		const start = this.now();
		const deadline = this.callTimeout === null ? null : AbortSignal.timeout(this.callTimeout);
		const given = [opts.signal, this.signal, deadline].filter((x): x is AbortSignal => !!x);
		const signal = given.length > 1 ? AbortSignal.any(given) : given[0];
		/** Aborted: by the caller as given, or by the call's timeout as an ObError. */
		const stopped = (error: unknown) => {
			if (deadline?.aborted && !opts.signal?.aborted && !this.signal?.aborted)
				return new ObError(0, "timeout", `${method} ${path}: no answer in ${(this.callTimeout ?? 0) / 1000} s`);
			return error;
		};
		let delay = 500;
		let serverErrors = 0;
		/** An earlier try may have reached OB and been applied. */
		let uncertain = false;
		for (let attempt = 1; ; attempt++) {
			if (signal?.aborted) throw stopped(signal.reason);
			let failure: ObError;
			let res: Response | null = null;
			try {
				res = await this.fetcher(this.url(path, opts.query, opts.admin), {
					method,
					headers: this.headers(who, opts.body !== undefined),
					body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
					signal,
				});
			} catch (error) {
				if (signal?.aborted) throw stopped(error);
				res = null;
				failure = networkError(method, path, error);
			}
			if (res?.ok) {
				try {
					const text = await res.text();
					return (text ? JSON.parse(text) : {}) as T;
				} catch (error) {
					if (signal?.aborted) throw stopped(error);
					failure = networkError(method, path, error);
				}
			} else if (res) {
				const err = await toError(res, method, path);
				const again = RETRY_STATUS.has(res.status) || (res.status >= 500 && ++serverErrors < this.tries);
				if (!again) {
					if (uncertain && opts.landed && res.status < 500) {
						const done = await opts.landed(err);
						if (done !== null) {
							this.log(`board ${method} ${path}: an earlier try had landed`);
							return done;
						}
					}
					throw err;
				}
				failure = err;
			}
			failure = failure!;
			if (failure.status !== 429) uncertain = true;
			if (this.now() - start + delay > budget) throw failure;
			this.log(`board ${failure.message}; try ${attempt + 1} in ${(delay / 1000).toFixed(1)} s`);
			try {
				await this.wait(delay, signal);
			} catch (error) {
				throw stopped(error);
			}
			delay = Math.min(20_000, delay * 2);
		}
	}

	/**
	 * GET /attachments/:id, sent once: the file's bytes as OB streams them (it honors one Range).
	 * The caller passes the response on; OB answers 404 for a file the token can't read.
	 */
	async download(who: Identity, id: string, range: string | null, signal?: AbortSignal): Promise<Response> {
		const path = `/attachments/${encodeURIComponent(id)}`;
		const headers: Record<string, string> = { authorization: `Bearer ${who.token}` };
		if (who.profile) headers["x-board-profile"] = who.profile;
		if (range) headers.range = range;
		const given = [signal, this.signal].filter((x): x is AbortSignal => !!x);
		let res: Response;
		try {
			res = await this.fetcher(this.url(path), {
				method: "GET",
				headers,
				signal: given.length > 1 ? AbortSignal.any(given) : given[0],
			});
		} catch (error) {
			throw networkError("GET", path, error);
		}
		if (!res.ok) throw await toError(res, "GET", path);
		return res;
	}

	/** The task now, when `ok` holds for it: what a write that may have landed asked for. */
	private async taskIf(who: Identity, id: string, ok: (t: NonNullable<WireMessage["task"]>) => boolean) {
		const m = (await this.thread(who, id, { limit: 1 })).message;
		return m.task && ok(m.task) ? { task: m } : null;
	}

	// ---- reads ---------------------------------------------------------------------------------

	/** `retry: false` for a reachability probe that must answer now (Setup's status). */
	me(who: Identity, opts: { retry?: boolean } = {}) {
		return this.call<{
			actor: string;
			principal: string;
			handle: string;
			name: string;
			profile: string | null;
			can: unknown;
		}>(who, "GET", "/me", opts);
	}

	tasks(
		who: Identity,
		q: { channel?: string; state?: string; label?: string[]; after?: string; limit?: number; needs?: string },
	) {
		return this.call<{ tasks: WireSummary[]; cursor: string }>(who, "GET", "/tasks", { query: q });
	}

	/** Every task in a channel or subtree, paged 500 at a time. */
	async allTasks(who: Identity, channel: string): Promise<WireSummary[]> {
		const out: WireSummary[] = [];
		let after: string | undefined;
		for (;;) {
			const page = await this.tasks(who, { channel, state: "all", limit: 500, after });
			out.push(...page.tasks);
			if (page.tasks.length < 500) return out;
			after = page.tasks[page.tasks.length - 1]!.message.id;
		}
	}

	threads(who: Identity, q: { channel?: string; label?: string[]; before?: string; limit?: number }) {
		return this.call<{ threads: WireSummary[]; cursor: string; older?: string | null }>(who, "GET", "/threads", {
			query: q,
		});
	}

	/** Every thread in a channel, newest last. */
	async allThreads(who: Identity, channel: string): Promise<WireSummary[]> {
		const out: WireSummary[] = [];
		let before: string | undefined;
		for (;;) {
			const page = await this.threads(who, { channel, limit: 500, before });
			out.unshift(...page.threads);
			if (!page.older) return out;
			before = page.older;
		}
	}

	thread(who: Identity, id: string, q: { after?: string; limit?: number } = {}) {
		return this.call<{ message: WireMessage; replies: WireMessage[]; cursor: string }>(who, "GET", `/messages/${id}`, {
			query: q,
		});
	}

	/** One message, root or reply. GET /messages/:id answers the thread around it. */
	async message(who: Identity, id: string): Promise<WireMessage> {
		const head = await this.thread(who, id, { limit: 1 });
		if (head.message.id === id) return head.message;
		const all = await this.allReplies(who, head.message.id);
		const found = all.replies.find((r) => r.id === id);
		if (!found) throw new ObError(404, "message_not_found", `message ${id} isn't in thread ${head.message.id}`);
		return found;
	}

	/** Every reply of a thread, oldest first. */
	async allReplies(who: Identity, id: string): Promise<{ message: WireMessage; replies: WireMessage[] }> {
		const first = await this.thread(who, id, { limit: 500 });
		const replies = [...first.replies];
		let last = replies[replies.length - 1]?.id;
		while (last && replies.length % 500 === 0) {
			const page = await this.thread(who, id, { after: last, limit: 500 });
			if (!page.replies.length) break;
			replies.push(...page.replies);
			last = page.replies[page.replies.length - 1]!.id;
		}
		return { message: first.message, replies };
	}

	channels(who: Identity, q: { prefix?: string; after?: string; limit?: number } = {}) {
		return this.call<{
			/** OB names a channel by `path`; `lastIndex` is the index of its newest message. */
			channels: { path: string; threads?: number; messages?: number; lastIndex?: number }[];
			next?: string | null;
		}>(who, "GET", "/channels", { query: q });
	}

	events(who: Identity, q: { after?: string; re?: string; channel?: string; last?: number; wait?: number } = {}) {
		return this.call<{ events: WireEvent[]; cursor: string }>(who, "GET", "/events", { query: q });
	}

	/** The log's head: where a feed that starts now begins. */
	async head(who: Identity): Promise<string> {
		return (await this.events(who)).cursor;
	}

	/** A post of this principal by its idempotency id, or null. */
	async posted(who: Identity, clientId: string): Promise<WireMessage | null> {
		try {
			return (await this.call<{ message: WireMessage }>(who, "GET", `/posts/${encodeURIComponent(clientId)}`)).message;
		} catch (error) {
			if (isObError(error, "post_not_found")) return null;
			throw error;
		}
	}

	// ---- the live feed -------------------------------------------------------------------------

	/**
	 * GET /events as SSE from `after`, forever: on a drop it reconnects from the last cursor it
	 * saw (each `id:` line, events and skipped stretches alike), backing off 1 s doubling to 30 s.
	 */
	follow(
		who: Identity,
		opts: { after: string; channel?: string },
		on: { event(e: WireEvent): void; state(s: FollowState): void; error?(e: unknown): void },
	): Follow {
		let cursor = opts.after;
		let stopped = false;
		let current: AbortController | null = null;
		let backoff = 1000;
		const run = async () => {
			while (!stopped) {
				current = new AbortController();
				const signal = current.signal;
				try {
					const res = await this.fetcher(this.url("/events", { after: cursor, channel: opts.channel }), {
						headers: { ...this.headers(who, false), accept: "text/event-stream" },
						signal,
					});
					if (!res.ok || !res.body) throw await toError(res, "GET", "/events");
					on.state("live");
					backoff = 1000;
					const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
					let buf = "";
					for (;;) {
						const { value, done } = await reader.read();
						if (done) break;
						buf += value;
						let cut = buf.indexOf("\n\n");
						while (cut >= 0) {
							const chunk = buf.slice(0, cut);
							buf = buf.slice(cut + 2);
							let id: string | null = null;
							const data: string[] = [];
							for (const line of chunk.split("\n")) {
								if (line.startsWith("id:")) id = line.slice(3).trim();
								else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
							}
							if (data.length) {
								try {
									on.event(JSON.parse(data.join("\n")) as WireEvent);
								} catch (error) {
									on.error?.(error);
								}
							}
							if (id) cursor = id;
							cut = buf.indexOf("\n\n");
						}
					}
				} catch (error) {
					if (stopped) return;
					if (!signal.aborted) on.error?.(error);
				}
				if (stopped) return;
				on.state("retrying");
				if (!signal.aborted) {
					await sleep(backoff);
					backoff = Math.min(30_000, backoff * 2);
				}
			}
		};
		void run();
		return {
			stop() {
				stopped = true;
				current?.abort();
			},
			reconnect() {
				current?.abort();
			},
			get cursor() {
				return cursor;
			},
		};
	}

	// ---- writes --------------------------------------------------------------------------------

	async post(
		who: Identity,
		body: { channel?: string; re?: string; text: string; labels?: Record<string, string>; id?: string; after?: string },
	) {
		return (await this.call<{ message: WireMessage }>(who, "POST", "/messages", { body })).message;
	}
	/** Edits, labels and reactions answer {ok}; these read the message back, so callers see the result. */
	async edit(who: Identity, id: string, body: { text: string; revision?: number }) {
		await this.call<{ ok: true }>(who, "POST", `/messages/${id}/edit`, { body });
		return this.message(who, id);
	}
	async label(
		who: Identity,
		id: string,
		body: { set?: Record<string, string>; unset?: string[]; if?: Record<string, string | null> },
	) {
		await this.call<{ ok: true }>(who, "POST", `/messages/${id}/labels`, {
			body,
			// A conditional write that landed fails its own `if` when sent again.
			landed: async (e) => {
				if (!body.if || !isObError(e, "label_conflict")) return null;
				const m = await this.message(who, id);
				const done =
					Object.entries(body.set ?? {}).every(([k, v]) => m.labels[k] === v) &&
					(body.unset ?? []).every((k) => m.labels[k] === undefined);
				return done ? { ok: true as const } : null;
			},
		});
		return this.message(who, id);
	}
	async react(who: Identity, id: string, emoji: string, remove = false) {
		await this.call<{ ok: true }>(who, "POST", `/messages/${id}/reactions`, {
			body: { emoji, ...(remove ? { remove } : {}) },
		});
		return this.message(who, id);
	}
	createTask(who: Identity, body: TaskBody) {
		return this.call<{ task: WireMessage }>(who, "POST", "/tasks", { body });
	}
	createTasks(who: Identity, channel: string, tasks: Omit<TaskBody, "channel" | "id">[], id?: string) {
		return this.call<{ tasks: WireMessage[] }>(who, "POST", "/tasks/batch", {
			body: { channel, tasks, ...(id ? { id } : {}) },
		});
	}
	block(who: Identity, id: string, body: { kind: string; reason: string }) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/block`, {
			body,
			landed: async (e) =>
				isObError(e, "task_blocked")
					? this.taskIf(who, id, (t) => t.state === "blocked" && t.blocked?.reason === body.reason)
					: null,
		});
	}
	unblock(who: Identity, id: string) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/unblock`, { body: {} });
	}
	cancel(who: Identity, id: string, reason: string) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/cancel`, {
			body: { reason },
			landed: async (e) => (isObError(e, "task_finished") ? this.taskIf(who, id, (t) => t.state === "canceled") : null),
		});
	}
	reopen(who: Identity, id: string) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/reopen`, { body: {} });
	}
	needs(who: Identity, id: string, needs: string[]) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/needs`, { body: { needs } });
	}
	/** Always with a token, so a retry answers the claim it already made instead of failing. */
	claim(who: Identity, id: string, opts: { lease?: number; token?: string } = {}) {
		const body = { ...opts, token: opts.token ?? randomBytes(32).toString("base64url") };
		return this.call<{ task: WireMessage; claim: { epoch: number; token: string; until: string } }>(
			who,
			"POST",
			`/tasks/${id}/claim`,
			{ body },
		);
	}
	complete(who: Identity, id: string, body: { epoch: number; token: string; result?: string }) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/complete`, {
			body,
			landed: async (e) =>
				isObError(e, "claim_lost")
					? this.taskIf(who, id, (t) => t.state === "completed" && t.epoch === body.epoch)
					: null,
		});
	}
	fail(who: Identity, id: string, body: { epoch: number; token: string; reason: string }) {
		return this.call<{ task: WireMessage }>(who, "POST", `/tasks/${id}/fail`, {
			body,
			landed: async (e) =>
				isObError(e, "claim_lost") ? this.taskIf(who, id, (t) => t.state === "failed" && t.epoch === body.epoch) : null,
		});
	}

	// ---- watchers ------------------------------------------------------------------------------

	registerWatchers(who: Identity, watch: Record<string, { tail: string }>) {
		return this.call<WatcherView>(who, "POST", "/watchers", { body: { watch } });
	}
	/** This token's registrations: none, or one per owner. */
	watchers(who: Identity) {
		return this.call<{ watchers: WatcherView[] }>(who, "GET", "/watchers");
	}
	matches(who: Identity, q: { wait?: number; limit?: number }, signal?: AbortSignal) {
		return this.call<{ matches: MatchView[] }>(who, "GET", "/watchers/matches", { query: q, signal, retry: false });
	}
	/** An ack that landed leaves no match: the retry's no_match means it's done. */
	ack(who: Identity, id: string, body: { lease: string; error?: string; skip?: boolean }) {
		return this.call<{ ok: true }>(who, "POST", `/watchers/matches/${id}/ack`, {
			body,
			landed: async (e) => (isObError(e, "no_match") ? { ok: true as const } : null),
		});
	}

	// ---- schemas and rules (OB extensions) -----------------------------------------------------

	schemas(who: Identity) {
		return this.call<{ schemas: SchemaView[] }>(who, "GET", "/schemas");
	}
	/** R1: same body as POST /schemas; also takes `pattern`. */
	registerSchema(who: Identity, def: SchemaDef) {
		return this.call<{ schema: SchemaView; created: boolean }>(who, "POST", "/_ob/schemas", { body: def });
	}
	rules(who: Identity) {
		return this.call<{ rules: RuleView[] }>(who, "GET", "/_ob/rules");
	}
	setRule(who: Identity, rule: Rule) {
		return this.call<{ rule: RuleView }>(who, "POST", "/_ob/rules", { body: rule });
	}
	deleteRule(who: Identity, channel: string) {
		return this.call<{ deleted: boolean }>(who, "POST", "/_ob/rules/delete", { body: { channel } });
	}

	// ---- admin ---------------------------------------------------------------------------------

	createBoard(admin: Identity, name: string) {
		return this.call<{ board: string; url: string; created: boolean }>(admin, "POST", "/api/admin/boards", {
			body: { name },
			admin: true,
		});
	}
}

async function toError(res: Response, method: string, path: string): Promise<ObError> {
	let body: { error?: unknown; message?: unknown; hint?: unknown; path?: unknown; schema?: unknown; rule?: unknown } =
		{};
	try {
		body = (await res.json()) as typeof body;
	} catch {}
	const e = body.error;
	const shaped =
		e && typeof e === "object"
			? (e as { code?: string; message?: string; hint?: string; path?: string; schema?: string; rule?: unknown })
			: { code: typeof e === "string" ? e : undefined, message: body.message as string | undefined };
	const code = shaped.code ?? `http_${res.status}`;
	const hint = (shaped.hint ?? body.hint) as string | undefined;
	const at = (shaped.path ?? body.path) as string | undefined;
	return new ObError(
		res.status,
		code,
		`${method} ${path}: ${res.status} ${code}: ${shaped.message ?? res.statusText}`,
		{
			...(hint ? { hint } : {}),
			...(at ? { path: at } : {}),
			...((shaped.schema ?? body.schema) ? { schema: (shaped.schema ?? body.schema) as string } : {}),
			...((shaped.rule ?? body.rule) ? { rule: shaped.rule ?? body.rule } : {}),
		},
	);
}
