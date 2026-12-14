// "Fill in secrets" on a secret item: bb's secret form, followed from the Inbox.
//
// bb 0.50 shows its secret form only inside a thread, opened by `bb secret request` (bb's
// built-in secrets plugin). So the plugin asks the requesting thread to run that command, finds
// the form among the thread's interactions and follows it through bb's events:
//
//   click                  a form already open in the thread with the item's names is reused;
//                          else the thread is asked to run bb secret request in the background
//                          (asking)
//   interaction.pending    a secrets/secret-request form with the item's names (waiting)
//   experimental_thread.events, thread.idle, one timer at the form's deadline
//                          the form's status: interrupted (cancelled, expired), or resolved with
//                          plugin_submitted (submitted). bb sets that before the secrets plugin
//                          writes the file, and the write can still fail, so submitted isn't done.
//   bb board-tasks secret-result, chained after bb secret request in the same shell line
//                          the command's exit code and its --json line: names and path when bb
//                          wrote the file (written), an error code when it didn't (failed). No word
//                          within CONFIRM_MS of the submit reads as failed too.
//   written                labels with the names, path, machine and time; the user's secret_added
//                          answer, which the notifier hands to the item's owner; one line to the
//                          requesting thread
//
// A cancelled, expired or failed form leaves the item waiting, and Fill in secrets works again on it.
//
// The first route is bb Tasks' own masked input in the Inbox card (server/secret-file.ts, docs/
// secret-input.md): a session per click, single use, with a nonce and a 10 minute expiry from the
// click. Its values go from the card to this process and into files.write, and nowhere else. bb's
// form in the thread, above, is the fallback.
//
// On the thread route values never pass through here: the plugin reads names and the path from
// the form's request and only the status from its result; it never answers the form. On the
// Inbox route they pass through saveInput() once, straight into writeSecrets().

import { createHash, randomBytes } from "node:crypto";
import { type AnswerRequest, UserError } from "./board/board";
import { secretFormLabels } from "./board/secret-labels";
import { oneLine } from "./board/vocab";
import { valueProblem, valueProblemText } from "./dotenv";
import {
	DEFAULT_ENV,
	type FileSdk,
	precheck,
	resolveTarget,
	SecretFileError,
	type SecretTarget,
	type ThreadPlace,
	writeSecrets,
} from "./secret-file";
import type { Item, SecretAsk, SecretForm, SecretFormState, SecretInputSession, ThreadId } from "../shared/model";

export { DEFAULT_ENV };

export const SECRETS_PLUGIN = "secrets";
export const SECRETS_RENDERER = "secret-request";
/** How long bb keeps a plugin form open by default; `bb secret request` sets no other. */
export const FORM_MS = 10 * 60_000;
/** A second click within this asks nothing new while the thread hasn't opened the form. */
export const ASK_AGAIN_MS = 2 * 60_000;
/** An ask that never became a form reads as cancelled after this, so the item can be retried. */
export const ASK_GIVES_UP_MS = 10 * 60_000;
/** After the user submits a form from bb Tasks' own line, how long it waits for that line's report. */
export const CONFIRM_MS = 2 * 60_000;
/** The same for any other form: the thread is asked to report, which takes an agent turn. */
export const REPORT_MS = 15 * 60_000;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** bb's pending interaction, narrowed to what the plugin reads. Other fields are ignored. */
export type FormInteraction = {
	id: string;
	threadId?: string;
	status: string;
	statusReason?: string | null;
	createdAt?: number;
	expiresAt?: number | null;
	resolvedAt?: number | null;
	origin?: { kind: string; pluginId?: string; rendererId?: string } | null;
	payload?: { kind?: string; data?: unknown } | null;
	resolution?: { kind?: string } | null;
};

// ---- pure reads -----------------------------------------------------------------------------------

/** The thread a secret item's form opens in: the one the item names, else the one that raised it. */
export function requestingThread(item: Item): ThreadId | null {
	return item.ask.secret?.thread ?? item.source ?? item.target;
}

export function isSecretForm(i: FormInteraction): boolean {
	return (
		i.origin?.kind === "plugin" && i.origin.pluginId === SECRETS_PLUGIN && i.origin.rendererId === SECRETS_RENDERER
	);
}

/** The names and the destination from the form's request. Nothing else is read from it. */
export function formFields(i: FormInteraction): { names: string[]; path: string | null } | null {
	const data = i.payload?.data as { destination?: { path?: unknown }; fields?: unknown } | null | undefined;
	if (!data || !Array.isArray(data.fields)) return null;
	const names = data.fields.map((f) => (f && typeof f.name === "string" && NAME.test(f.name) ? f.name : null));
	if (!names.length || names.includes(null)) return null;
	const path = typeof data.destination?.path === "string" ? data.destination.path : null;
	return { names: names as string[], path };
}

const sameNames = (a: string[], b: string[]) => {
	const x = [...new Set(a)].sort();
	const y = [...new Set(b)].sort();
	return x.length === y.length && x.every((n, i) => n === y[i]);
};

/** Absolute: the same file. Relative: the form's absolute path ends with it. */
export function samePath(want: string, got: string): boolean {
	const trim = (p: string) => p.replace(/\/+$/, "");
	if (want.startsWith("/")) return trim(want) === trim(got);
	const rel = trim(want.replace(/^(\.\/)+/, ""));
	return trim(got) === rel || trim(got).endsWith(`/${rel}`);
}

/** The file an item's form writes: the one it names, else the default its ask uses. */
export const envOf = (secret: SecretAsk) => secret.writeEnv ?? DEFAULT_ENV;

/** A form in `thread` that fills this item: the secrets plugin's form with exactly its names and its file. */
export function matchesItem(i: FormInteraction, secret: SecretAsk, thread: ThreadId): boolean {
	if (!isSecretForm(i) || (i.threadId && i.threadId !== thread)) return false;
	const f = formFields(i);
	return !!f?.path && sameNames(f.names, secret.names) && samePath(envOf(secret), f.path);
}

export const isOpen = (i: { status: string }) => i.status === "pending" || i.status === "resolving";

const REASONS: Record<string, string> = {
	user: "You closed the form",
	timeout: "No one filled it in before it timed out",
	"request-aborted": "The command that opened it stopped",
	"thread-stopped": "The thread stopped",
	"thread-deleted": "The thread was deleted",
	"server-restarted": "bb restarted",
	"plugin-disposed": "bb's secrets plugin reloaded",
	"write-conflict": "The file changed while bb wrote it",
	"no-form": "The thread didn't open the form",
	"no-confirmation": "The thread never said whether bb wrote the file. Check the file, or fill it in again",
	closed: "The form closed without values",
};

/** bb's reason code in plain words. Unknown codes read generically: they come from bb, not the user. */
export function reasonText(code: string | null | undefined): string {
	if (!code) return REASONS.closed!;
	return REASONS[code] ?? `The form closed (${oneLine(code, 40).replace(/[^\w .-]/g, "")})`;
}

/** `bb secret request --json` error codes, in plain words. Only the code is read, never the message. */
const WRITE_FAILURES: Record<string, string> = {
	dotenv_write_conflict: "The file changed twice while bb wrote it, so bb wrote nothing",
	unexpected_secret_response: "The form came back with other names than it asked for",
	missing_host: "The thread's machine wasn't reachable",
	missing_thread: "bb couldn't tell which thread ran the command",
	missing_cwd: "bb couldn't tell which thread ran the command",
	invalid_write_env: "bb couldn't use the env file's path",
	invalid_variable_name: "A name isn't a valid env var name",
	duplicate_variable_name: "A name is listed twice",
};

/** Why bb didn't write the file. An unknown code reads generically. */
export function writeFailureText(code: string | null | undefined): string {
	if (!code) return "bb didn't write the file. The thread's output says why";
	return WRITE_FAILURES[code] ?? `bb didn't write the file (${oneLine(code, 40).replace(/[^\w .-]/g, "")})`;
}

/**
 * What `bb secret request --json` printed, read for metadata only: on success
 * `{"path","names","added","updated","unchanged"}`, on failure `{"ok":false,"error":{"code"}}`.
 * The success line can't hold a value; from a failure only the code is kept.
 */
export function parseResult(
	exit: number,
	output: string | undefined,
): { ok: true; path: string | null; names: string[] | null } | { ok: false; code: string | null } {
	let json: unknown = null;
	try {
		json = output ? JSON.parse(output.trim()) : null;
	} catch {
		json = null;
	}
	const o = (json && typeof json === "object" ? json : {}) as {
		path?: unknown;
		names?: unknown;
		ok?: unknown;
		error?: { code?: unknown } | null;
	};
	if (exit !== 0 || o.ok === false) {
		const code = typeof o.error?.code === "string" ? o.error.code : null;
		return { ok: false, code };
	}
	const names =
		Array.isArray(o.names) && o.names.every((n) => typeof n === "string" && NAME.test(n))
			? (o.names as string[])
			: null;
	return { ok: true, path: typeof o.path === "string" ? o.path : null, names };
}

/** Where a form stands, from bb's interaction. Submitted isn't written: the write comes after. */
export function formStatus(i: FormInteraction): { state: Exclude<SecretFormState, "asking">; reason: string | null } {
	if (isOpen(i)) return { state: "waiting", reason: null };
	if (i.status === "resolved")
		return i.resolution?.kind === "plugin_submitted"
			? { state: "submitted", reason: null }
			: { state: "cancelled", reason: reasonText("closed") };
	if (i.statusReason === "timeout") return { state: "expired", reason: reasonText("timeout") };
	return { state: "cancelled", reason: reasonText(i.statusReason ?? null) };
}

/** The shell command that opens bb's secret form. `--write-env` is required by bb. */
export function secretRequestCommand(s: SecretAsk): string {
	const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
	return [
		"bb secret request",
		...s.names.map(quote),
		"--write-env",
		quote(s.writeEnv ?? DEFAULT_ENV),
		...(s.purpose ? ["--purpose", quote(s.purpose)] : []),
	].join(" ");
}

/**
 * The line the thread runs: the form, then bb Tasks gets its exit code and its --json line, which
 * hold names, the path or an error code. The values go from the form to the file and nowhere else.
 */
export function secretRequestScript(itemId: string, s: SecretAsk): string {
	const id = `'${itemId.replace(/'/g, `'\\''`)}'`;
	return `out=$(${secretRequestCommand(s)} --json); rc=$?; printf '%s\\n' "$out"; bb board-tasks secret-result ${id} --exit "$rc" --result "$out"`;
}

const itemName = (item: Item) => `item #${item.number ?? item.id}${item.task ? ` (${item.task.key})` : ""}`;

/** What the requesting thread reads when the user clicks Fill in secrets. */
export function askMessage(item: Item, secret: SecretAsk): string {
	return [
		`[bb-tasks] The user clicked Fill in secrets on ${itemName(item)}. Open bb's secret form now with this command.`,
		"Run it as one line in the background (Bash with run_in_background: true), or with a timeout of at least 11 minutes. The form stays open for 10 minutes and closes as soon as the command dies, so a short timeout cancels it. The part after the form tells bb Tasks whether bb wrote the file: keep it.",
		secretRequestScript(item.id, secret),
		"Never ask for the values in chat, and never print or read the file back. bb Tasks tells you when bb has written the values. If the form closes or the write fails, do nothing: the item stays open and the user tries again from the Inbox.",
	].join("\n");
}

const where = (form: { path: string | null; machine: string | null }) =>
	`${form.path ?? "the env file"}${form.machine ? ` on ${form.machine}` : ""}`;

/** The user's answer on the item: metadata only. */
export function writtenAnswer(form: { names: string[]; path: string | null; machine: string | null }): string {
	return `${form.names.join(", ")} written to ${where(form)}.`;
}

/** The one line the requesting thread gets once the file is written. Names and the path only. */
export function writtenMessage(
	item: Item,
	form: { names: string[]; path: string | null; machine: string | null; via?: "thread" | "inbox" },
) {
	const who = form.via === "inbox" ? "bb Tasks" : "bb";
	return `[bb-tasks] The user filled in ${form.names.join(", ")} for ${itemName(item)}: ${who} wrote them to ${where(form)}. Read them from that file; never print it.`;
}

/** A bb error as its status and code, for a log line. Never its message, never a value. */
function failureCode(error: unknown): string {
	const e = (error ?? {}) as { status?: unknown; code?: unknown; name?: unknown };
	return [e.name, e.status, e.code].filter((x) => typeof x === "string" || typeof x === "number").join(" ") || "unknown";
}

/**
 * For a form bb Tasks' line didn't open (the thread's own, or one shared with another item):
 * after the submit, ask the thread once to report how its command ended.
 */
export function reportMessage(item: Item): string {
	return [
		`[bb-tasks] The user submitted bb's secret form for ${itemName(item)}. bb Tasks didn't open that form, so nothing tells it whether bb wrote the file.`,
		"When the bb secret request command that opened it has finished, run this with its exit code and the JSON line it printed on success (names and a path, never values):",
		`bb board-tasks secret-result '${item.id.replace(/'/g, `'\\''`)}' --exit <exit code> --result '<that JSON line>'`,
		"If it failed, pass its exit code and its --json error line, or leave --result out. Never print or read the env file.",
	].join("\n");
}

// ---- the follower ---------------------------------------------------------------------------------

/** The bb calls this needs, so tests can fake them. */
export type FormSdk = {
	threads: {
		get(args: { threadId: string; include?: "host" }): Promise<unknown>;
		interactions: {
			list(args: { threadId: string }): Promise<unknown>;
			get(args: { threadId: string; interactionId: string }): Promise<unknown>;
			cancel(args: { threadId: string; interactionId: string }): Promise<unknown>;
		};
		storageLocation?(args: { threadId: string }): Promise<unknown>;
	};
	hosts?: { get(args: { hostId: string }): Promise<unknown> };
	/** The Inbox input: the thread's workspace and storage folder, and the file calls. */
	environments?: { get(args: { environmentId: string }): Promise<unknown> };
	files?: FileSdk["files"];
};

/** The board calls this needs. */
export type FormBoard = {
	now(): number;
	item(id: string): Item;
	/** Secret items that still wait on the user. */
	openSecretItems(): Item[];
	labelItem(id: string, labels: { set: Record<string, string>; unset: string[] }): Promise<void>;
	answer(input: AnswerRequest): Promise<unknown>;
	/** The item root's `host` label: the machine its filer named, if any. */
	hostLabel(id: string): string | null;
};

/** One open Inbox input. Memory only: a restart closes every input. */
type Session = {
	/** sha256 of the nonce, hex. The nonce itself is never kept. */
	key: string;
	itemId: string;
	thread: ThreadId;
	target: SecretTarget;
	names: string[];
	writeEnv: string | null;
	overwrite: boolean;
	expiresAt: number;
};

const hashNonce = (nonce: string) => createHash("sha256").update(nonce, "utf8").digest("hex");
/** What the labels show of a session: enough to tell sessions apart, useless to open one. */
const publicId = (key: string) => `in_${key.slice(0, 16)}`;
const NONCE = /^[A-Za-z0-9_-]{43}$/;

/** Shown when a save or cancel names a session that isn't open. */
export const CLOSED = "This input has closed. Fill in secrets opens a new one.";

type Stored = Omit<SecretForm, "threadTitle">;

/** How long a submitted form waits for word of the write. */
const boundOf = (form: { chained: boolean }) => (form.chained ? CONFIRM_MS : REPORT_MS);
type Timer = { cancel(): void };

export class SecretForms {
	/** Threads with an item whose form the plugin follows: thread -> item ids. */
	private readonly watched = new Map<ThreadId, Set<string>>();
	private readonly timers = new Map<string, Timer>();
	private readonly running = new Map<ThreadId, Promise<void>>();
	private readonly again = new Set<ThreadId>();
	/** Every move on a thread's forms runs one at a time, so a late read never overwrites a newer state. */
	private readonly locks = new Map<ThreadId, Promise<unknown>>();
	private readonly told = new Set<string>();

	constructor(
		private readonly sdk: FormSdk,
		private readonly board: FormBoard,
		private readonly send: (thread: ThreadId, text: string) => Promise<unknown>,
		private readonly log: (message: string, error?: unknown) => void = () => {},
		private readonly schedule: (fn: () => void, ms: number) => Timer = (fn, ms) => {
			const t = setTimeout(fn, Math.min(Math.max(ms, 0), 2 ** 31 - 1));
			t.unref?.();
			return { cancel: () => clearTimeout(t) };
		},
	) {}

	/** Open Inbox inputs by sha256(nonce). */
	private readonly sessions = new Map<string, Session>();

	/** bb's form in the thread: reuses an open form, else asks the thread to open one. The Inbox input's fallback. */
	async request(itemId: string): Promise<{ opened: ThreadId; form: Stored }> {
		const first = this.board.item(itemId);
		if (first.ask.kind !== "secret" || !first.ask.secret) throw new UserError("This is not a secret request.");
		const thread = requestingThread(first);
		if (!thread) throw new UserError("This secret request names no thread.");
		return this.exclusive(thread, () => this.requestNow(itemId, thread));
	}

	private async requestNow(itemId: string, thread: ThreadId): Promise<{ opened: ThreadId; form: Stored }> {
		const item = this.board.item(itemId);
		const secret = item.ask.secret!;
		if (item.status.is !== "waiting") throw new UserError("This item is answered already.");
		const form = item.secretForm;
		if (form?.state === "written") {
			await this.finish(item, form);
			return { opened: thread, form };
		}
		// Submitted a moment ago: bb is writing the file. Don't open another form over it.
		if (form?.state === "submitted" && this.board.now() - form.at < boundOf(form)) return { opened: thread, form };
		// The user chose the thread's form over an open Inbox input: that input closes.
		this.dropSessions(item.id);
		// The form we follow is still open.
		if (form?.via === "thread" && form.state === "waiting" && form.request) {
			const i = await this.getInteraction(form.thread, form.request);
			if (i && isOpen(i)) return { opened: thread, form };
		}
		// A form the thread opened already, on our ask or its own.
		const open = (await this.listForms(thread)).find((i) => isOpen(i) && matchesItem(i, secret, thread));
		if (open) return { opened: thread, form: await this.waiting(item, thread, open, false) };
		// Asked a moment ago and the thread hasn't got to it: don't ask twice.
		if (form?.state === "asking" && form.thread === thread && this.board.now() - form.at < ASK_AGAIN_MS)
			return { opened: thread, form };
		await this.send(thread, askMessage(item, secret));
		const next: Stored = {
			state: "asking",
			via: "thread",
			thread,
			request: null,
			chained: false,
			at: this.board.now(),
			expiresAt: null,
			reason: null,
			path: null,
			machine: null,
			names: secret.names,
		};
		await this.write(item.id, next);
		this.arm(item.id, thread, ASK_GIVES_UP_MS + 1000);
		return { opened: thread, form: next };
	}

	// ---- the Inbox input ---------------------------------------------------------------------------

	/**
	 * Fill in secrets: opens the Inbox input for a waiting secret item. Names, the path, the thread
	 * and the machine come from the OB item and bb, never from the caller. Returns a fresh nonce,
	 * which only this answer carries; any older input on the item closes. When the thread has no
	 * workspace bb knows, the input can't work there and bb's form in the thread opens instead.
	 * A refusal (path, symlink, overwrite, machine) stays a refusal.
	 */
	async openInput(
		itemId: string,
	): Promise<
		| { via: "inbox"; form: Stored; session: SecretInputSession }
		| { via: "thread"; opened: ThreadId; form: Stored }
	> {
		const first = this.board.item(itemId);
		if (first.ask.kind !== "secret" || !first.ask.secret) throw new UserError("This is not a secret request.");
		const thread = requestingThread(first);
		if (!thread) throw new UserError("This secret request names no thread.");
		return this.exclusive(thread, async () => {
			const item = this.board.item(itemId);
			const secret = item.ask.secret!;
			if (item.status.is !== "waiting") throw new UserError("This item is answered already.");
			const form = item.secretForm;
			if (form?.state === "written") {
				await this.finish(item, form);
				throw new UserError("These secrets are written already.");
			}
			if (form?.via === "thread" && form.state === "submitted" && this.board.now() - form.at < boundOf(form))
				throw new UserError("bb is writing this item's file from the thread's form. Wait for it to finish.");
			const place = await this.placeOf(thread);
			let target: SecretTarget;
			try {
				target = resolveTarget(secret.writeEnv, place);
			} catch (error) {
				if (error instanceof SecretFileError && error.code === "no_workspace")
					return { via: "thread" as const, ...(await this.requestNow(itemId, thread)) };
				throw error;
			}
			const named = this.board.hostLabel(item.id);
			if (named && named.toLowerCase() !== (place.machine ?? "").toLowerCase())
				throw new SecretFileError(
					"host",
					`The item names ${named}, but its thread runs on ${place.machine ?? "another machine"}. bb Tasks only writes on the thread's machine.`,
				);
			const overwrite = item.secretOverwrite;
			const { present } = await precheck(this.files(), target, secret.names, overwrite);
			this.dropSessions(item.id);
			const nonce = randomBytes(32).toString("base64url");
			const key = hashNonce(nonce);
			const now = this.board.now();
			const expiresAt = now + FORM_MS;
			const next: Stored = {
				state: "waiting",
				via: "inbox",
				thread,
				request: publicId(key),
				chained: false,
				at: now,
				expiresAt,
				reason: null,
				path: target.path,
				machine: target.machine,
				names: secret.names,
			};
			await this.write(item.id, next);
			this.sessions.set(key, {
				key,
				itemId: item.id,
				thread,
				target,
				names: [...secret.names],
				writeEnv: secret.writeEnv,
				overwrite,
				expiresAt,
			});
			this.arm(item.id, thread, FORM_MS + 1000);
			return {
				via: "inbox" as const,
				form: next,
				session: {
					nonce,
					expiresAt,
					expiresInMs: FORM_MS,
					names: [...secret.names],
					path: target.path,
					machine: target.machine,
					overwrite,
					replaces: overwrite ? present : [],
				},
			};
		});
	}

	/**
	 * Save on the Inbox input. The nonce works once: its session is gone before anything else
	 * runs. The item must still wait with this session's names, path, thread and overwrite; the
	 * values must be exactly its names, one line each. Values go to writeSecrets and nowhere else:
	 * not into a label, an answer, a message, a log line or an error.
	 */
	async saveInput(itemId: string, nonce: string, values: Record<string, unknown>): Promise<{ form: Stored }> {
		const key = typeof nonce === "string" && NONCE.test(nonce) ? hashNonce(nonce) : null;
		const session = key ? this.sessions.get(key) : undefined;
		if (!session) throw new UserError(CLOSED);
		this.sessions.delete(session.key);
		if (session.itemId !== itemId) throw new UserError(CLOSED);
		return this.exclusive(session.thread, async () => {
			const item = this.board.item(itemId);
			const form = item.secretForm;
			const secret = item.ask.secret;
			if (item.status.is !== "waiting" || !secret) throw new UserError("This item is answered already.");
			if (!form || form.via !== "inbox" || form.state !== "waiting" || form.request !== publicId(session.key))
				throw new UserError(CLOSED);
			const now = this.board.now();
			if (now >= session.expiresAt) {
				await this.close(item, form, "expired", "The input timed out before you saved");
				throw new UserError("The input expired. Nothing was written. Fill in secrets opens a new one.");
			}
			if (
				!sameNames(secret.names, session.names) ||
				(secret.writeEnv ?? null) !== session.writeEnv ||
				item.secretOverwrite !== session.overwrite ||
				requestingThread(item) !== session.thread
			) {
				await this.close(item, form, "cancelled", "The item changed while the input was open");
				throw new UserError("The item changed while the input was open. Nothing was written.");
			}
			// Only the declared names, copied out; anything else in the input is never touched.
			const given = Object.keys(values ?? {});
			const extra = given.filter((n) => !session.names.includes(n));
			const clean: Record<string, string> = {};
			let bad: string | null = null;
			for (const name of session.names) {
				const v = Object.hasOwn(values ?? {}, name) ? values[name] : undefined;
				const problem = valueProblem(v);
				if (problem) bad ??= valueProblemText(name, problem);
				else clean[name] = v as string;
			}
			if (extra.length || bad) {
				// Fixed sentences: they name the field, never the value.
				const reason = extra.length
					? "The input sent names this item doesn't ask for."
					: bad!;
				await this.close(item, form, "failed", reason.replace(/\.$/, ""));
				throw new UserError(`${reason} Nothing was written.`);
			}
			this.timers.get(item.id)?.cancel();
			try {
				await writeSecrets(this.files(), session.target, clean, session.overwrite);
			} catch (error) {
				const reason =
					error instanceof SecretFileError ? error.message.replace(/\.$/, "") : "bb Tasks couldn't write the file";
				await this.close(item, form, "failed", reason);
				if (!(error instanceof SecretFileError)) this.log("bb Tasks: writing secrets failed", failureCode(error));
				throw new UserError(error instanceof SecretFileError ? error.message : `${reason}. Nothing was written.`);
			}
			const written = await this.finish(item, {
				...form,
				path: session.target.path,
				machine: session.target.machine,
			});
			return { form: written };
		});
	}

	/** Cancel on the Inbox input, or the card closed it. A nonce that isn't open changes nothing. */
	async cancelInput(itemId: string, nonce: string): Promise<{ form: Stored | null }> {
		const key = typeof nonce === "string" && NONCE.test(nonce) ? hashNonce(nonce) : null;
		const session = key ? this.sessions.get(key) : undefined;
		if (!session || session.itemId !== itemId) return { form: this.board.item(itemId).secretForm };
		this.sessions.delete(session.key);
		return this.exclusive(session.thread, async () => {
			const item = this.board.item(itemId);
			const form = item.secretForm;
			if (item.status.is !== "waiting" || !form || form.via !== "inbox" || form.request !== publicId(session.key))
				return { form };
			return { form: await this.close(item, form, "cancelled", "You closed the input") };
		});
	}

	/** Ends every Inbox input open on an item. */
	private dropSessions(itemId: string) {
		for (const [key, s] of this.sessions) if (s.itemId === itemId) this.sessions.delete(key);
	}

	private async close(item: Item, form: Stored, state: "cancelled" | "expired" | "failed", reason: string) {
		this.dropSessions(item.id);
		const next: Stored = { ...form, state, reason, at: this.board.now(), expiresAt: null };
		await this.write(item.id, next);
		return next;
	}

	private files(): FileSdk {
		if (!this.sdk.files) throw new UserError("This bb has no file API for plugins.");
		return { files: this.sdk.files };
	}

	/** The thread's machine, workspace and storage folder, from bb. */
	private async placeOf(thread: ThreadId): Promise<ThreadPlace> {
		let t: { environmentId?: string | null };
		try {
			t = (await this.sdk.threads.get({ threadId: thread })) as { environmentId?: string | null };
		} catch {
			throw new UserError("bb doesn't know the thread this item names.");
		}
		const env =
			t.environmentId && this.sdk.environments
				? ((await this.sdk.environments.get({ environmentId: t.environmentId }).catch(() => null)) as {
						hostId?: string | null;
						path?: string | null;
					} | null)
				: null;
		const loc = this.sdk.threads.storageLocation
			? ((await this.sdk.threads.storageLocation({ threadId: thread }).catch(() => null)) as {
					hostId?: string;
					storageRootPath?: string;
				} | null)
			: null;
		const hostId = env?.hostId ?? loc?.hostId ?? null;
		if (!hostId) throw new SecretFileError("host", "bb knows no machine for the thread this item names.");
		return {
			hostId,
			machine: await this.machineOf(thread, hostId),
			workspace: env?.hostId === hostId ? (env.path ?? null) : null,
			storage: loc?.hostId === hostId ? (loc.storageRootPath ?? null) : null,
		};
	}

	/**
	 * bb's interaction.pending: a secret form in some thread. Links it to one item it fills: one
	 * still asking first, else one with no open form. When every item it fills already shows an open
	 * form and only one item could take it, it's a duplicate and gets closed. A form another item
	 * could take is never closed.
	 */
	async onPending(thread: ThreadId, interaction: FormInteraction): Promise<void> {
		if (!isSecretForm(interaction) || !isOpen(interaction)) return;
		await this.exclusive(thread, async () => {
			const fills = this.board.openSecretItems().filter((item) => {
				const secret = item.ask.secret;
				const form = item.secretForm;
				return (
					!!secret &&
					requestingThread(item) === thread &&
					form?.state !== "written" &&
					// An open Inbox input holds the item; a closed one doesn't.
					!(form?.via === "inbox" && form.state === "waiting") &&
					matchesItem(interaction, secret, thread)
				);
			});
			if (fills.some((item) => item.secretForm?.request === interaction.id)) return;
			const free: Item[] = [];
			const holding: Item[] = [];
			for (const item of fills) {
				const form = item.secretForm;
				const old = form?.state === "waiting" && form.request ? await this.getInteraction(thread, form.request) : null;
				(old && isOpen(old) ? holding : free).push(item);
			}
			const taker = free.find((item) => item.secretForm?.state === "asking") ?? free[0];
			if (taker) {
				// Only an item that was asking can have its form from bb Tasks' line.
				await this.waiting(taker, thread, interaction, taker.secretForm?.state === "asking");
				return;
			}
			if (holding.length === 1)
				await this.sdk.threads.interactions
					.cancel({ threadId: thread, interactionId: interaction.id })
					.catch((e) => this.log("bb Tasks: closing a second secret form failed", e));
		});
	}

	/**
	 * `bb board-tasks secret-result`: how `bb secret request` ended, from the thread that ran it.
	 *
	 * bb's CLI takes the calling thread from BB_THREAD_ID, which any shell can set, so the thread is
	 * a hint, not proof. A success counts only for a form linked to this item whose interaction bb
	 * shows as resolved with plugin_submitted, and only with the command's own --json line naming
	 * this item's variables and file. So a report can't close an item the user never submitted.
	 * A failure counts while no form is open: it can only make the item retryable.
	 */
	async confirm(input: { itemId: string; thread: ThreadId | undefined; exit: number; output: string | undefined }) {
		const first = this.board.item(input.itemId);
		const secret = first.ask.secret;
		if (first.ask.kind !== "secret" || !secret) throw new UserError("This is not a secret request.");
		const thread = first.secretForm?.thread ?? requestingThread(first);
		if (!input.thread || input.thread !== thread)
			throw new UserError("Run this from the thread bb Tasks asked to open the form.");
		const result = parseResult(input.exit, input.output);
		return this.exclusive(thread, async () => {
			const item = this.board.item(input.itemId);
			const form = item.secretForm;
			if (item.status.is !== "waiting" || form?.state === "written") return "bb Tasks: this item is done already.";
			const i = form?.via === "thread" && form.request ? await this.getInteraction(thread, form.request) : null;
			if (result.ok) {
				if (
					!form ||
					!i ||
					!["waiting", "submitted", "unconfirmed"].includes(form.state) ||
					i.status !== "resolved" ||
					i.resolution?.kind !== "plugin_submitted"
				)
					throw new UserError("bb shows no submitted form for this item: bb Tasks left it as it was.");
				if (!result.names || !result.path)
					throw new UserError("Pass the --json line bb secret request printed: bb Tasks left the item as it was.");
				if (!sameNames(result.names, secret.names))
					throw new UserError("Those aren't this item's names: bb Tasks left the item as it was.");
				if (!samePath(envOf(secret), result.path) || (form.path && !samePath(form.path, result.path)))
					throw new UserError("That isn't this item's env file: bb Tasks left the item as it was.");
				await this.finish(item, { ...form, path: result.path });
				// Another item showing the same form filled the same names into the same file.
				for (const other of this.board.openSecretItems())
					if (other.id !== item.id && other.secretForm?.via === "thread" && other.secretForm.request === form.request)
						await this.finish(other, { ...other.secretForm, path: result.path });
				return "bb Tasks: recorded that bb wrote the file.";
			}
			if (result.code === "secret_request_cancelled") {
				// The form closed: bb's interaction says how.
				await this.checkOnce(thread);
				return "bb Tasks: the form closed; the item stays open.";
			}
			if (i && isOpen(i)) return "bb Tasks: the form is still open; the item stays as it is.";
			if (!form || ["asking", "waiting", "submitted", "unconfirmed"].includes(form.state)) {
				await this.write(item.id, {
					...(form ?? {
						via: "thread" as const,
						thread,
						request: null,
						chained: false,
						expiresAt: null,
						path: null,
						machine: null,
						names: secret.names,
					}),
					state: "failed",
					reason: writeFailureText(result.code),
					at: this.board.now(),
				});
			}
			return "bb Tasks: recorded that bb didn't write the file; the item stays open.";
		});
	}

	/** Something happened in a thread: look at the forms followed there. Cheap when there are none. */
	touched(thread: ThreadId): void {
		if (this.watched.has(thread)) void this.check(thread);
	}

	/** Reads the followed forms of one thread and moves their items on. One run per thread at a time. */
	check(thread: ThreadId): Promise<void> {
		const running = this.running.get(thread);
		if (running) {
			this.again.add(thread);
			return running;
		}
		const run = (async () => {
			try {
				do {
					this.again.delete(thread);
					await this.exclusive(thread, () => this.checkOnce(thread));
				} while (this.again.has(thread));
			} catch (error) {
				this.log("bb Tasks: following a secret form failed", error);
			} finally {
				this.running.delete(thread);
			}
		})();
		this.running.set(thread, run);
		return run;
	}

	private async checkOnce(thread: ThreadId) {
		const ids = this.watched.get(thread);
		if (!ids) return;
		for (const id of [...ids]) {
			let item: Item;
			try {
				item = this.board.item(id);
			} catch {
				this.unwatch(id, thread);
				continue;
			}
			const form = item.secretForm;
			if (!form || form.thread !== thread || item.status.is !== "waiting" || item.ask.kind !== "secret") {
				this.unwatch(id, thread);
				continue;
			}
			if (form.state === "written") await this.finish(item, form);
			else if (form.state === "waiting" && form.request) {
				if (form.via === "inbox") {
					// The input's own deadline. A restart forgets every session, so one the labels
					// still show as open, with no session behind it, closes too.
					const live = [...this.sessions.values()].some(
						(x) => x.itemId === item.id && publicId(x.key) === form.request,
					);
					if (form.expiresAt !== null && this.board.now() >= form.expiresAt)
						await this.close(item, form, "expired", "The input timed out before you saved");
					else if (!live) await this.close(item, form, "cancelled", "bb Tasks restarted, which closed the input");
				} else {
					const i = await this.getInteraction(thread, form.request);
					if (i) await this.apply(item, form, i);
				}
			} else if (form.state === "submitted") {
				if (this.board.now() - form.at >= boundOf(form))
					await this.write(item.id, {
						...form,
						state: "unconfirmed",
						reason: reasonText("no-confirmation"),
						at: this.board.now(),
					});
			} else if (form.state === "asking") {
				const secret = item.ask.secret!;
				const open = (await this.listForms(thread)).find((i) => isOpen(i) && matchesItem(i, secret, thread));
				if (open) await this.waiting(item, thread, open, true);
				else if (this.board.now() - form.at >= ASK_GIVES_UP_MS)
					await this.write(item.id, {
						...form,
						state: "cancelled",
						reason: reasonText("no-form"),
						at: this.board.now(),
					});
			} else this.unwatch(id, thread);
		}
	}

	/** On start: pick up every form the labels say is open or written, and look at it now. */
	async reconcile(): Promise<void> {
		const threads = new Set<ThreadId>();
		for (const item of this.board.openSecretItems()) {
			const form = item.secretForm;
			if (!form || ["cancelled", "expired", "failed", "unconfirmed"].includes(form.state)) continue;
			this.watch(item.id, form.thread);
			threads.add(form.thread);
			const now = this.board.now();
			if (form.state === "asking") this.arm(item.id, form.thread, form.at + ASK_GIVES_UP_MS + 1000 - now);
			else if (form.state === "waiting" && form.expiresAt !== null)
				this.arm(item.id, form.thread, form.expiresAt + 1500 - now);
			else if (form.state === "submitted") this.arm(item.id, form.thread, form.at + boundOf(form) + 1000 - now);
		}
		for (const thread of threads) await this.check(thread);
	}

	dispose(): void {
		for (const t of this.timers.values()) t.cancel();
		this.timers.clear();
		this.watched.clear();
	}

	// ---- moves ------------------------------------------------------------------------------------

	private async waiting(item: Item, thread: ThreadId, i: FormInteraction, chained: boolean): Promise<Stored> {
		const fields = formFields(i);
		const expiresAt = i.expiresAt ?? (i.createdAt ?? this.board.now()) + FORM_MS;
		const next: Stored = {
			state: "waiting",
			via: "thread",
			thread,
			request: i.id,
			chained,
			at: this.board.now(),
			expiresAt,
			reason: null,
			path: fields?.path ?? null,
			machine: item.secretForm?.machine ?? null,
			names: item.ask.secret?.names ?? fields?.names ?? [],
		};
		await this.write(item.id, next);
		this.arm(item.id, thread, expiresAt - this.board.now() + 1500);
		return next;
	}

	private async apply(item: Item, form: Stored, i: FormInteraction) {
		const s = formStatus(i);
		if (s.state === "waiting") return;
		const at = i.resolvedAt ?? this.board.now();
		await this.write(item.id, { ...form, state: s.state, reason: s.reason, at, expiresAt: null });
		if (s.state !== "submitted") return;
		// The write comes next. Its word comes through confirm(); this timer reads silence as unconfirmed.
		this.arm(item.id, form.thread, at + boundOf(form) + 1000 - this.board.now());
		// No line of ours opened this form, nor one shared with an item whose line did: ask the thread.
		const reported = this.board
			.openSecretItems()
			.some((other) => other.secretForm?.request === form.request && other.secretForm.chained);
		if (!form.chained && !reported && !this.told.has(`report:${form.request}`)) {
			this.told.add(`report:${form.request}`);
			await this.send(form.thread, reportMessage(item)).catch((e) =>
				this.log("bb Tasks: asking the thread to report the write failed", e),
			);
		}
	}

	/**
	 * bb wrote the file. Labels first (names, path, machine, time), then the user's secret_added
	 * answer, which unblocks the item and goes to its owner like any answer, who closes it. The
	 * requesting thread gets one line unless it is that owner. Safe to run again: the answer
	 * reuses its id and labels that already say written stay.
	 */
	private async finish(item: Item, form: Stored): Promise<Stored> {
		let written = form;
		if (item.secretForm?.state !== "written") {
			written = {
				...form,
				state: "written",
				reason: null,
				at: this.board.now(),
				expiresAt: null,
				machine: form.machine ?? (await this.machineOf(form.thread)),
				names: item.ask.secret?.names ?? form.names,
			};
			await this.write(item.id, written);
		}
		await this.board.answer({
			id: item.id,
			action: "secret_added",
			text: writtenAnswer(written),
			clientId: `secret-${written.request ?? item.id}`,
		});
		this.unwatch(item.id, form.thread);
		const key = `${item.id}:${written.request}`;
		if (form.thread !== item.target && !this.told.has(key)) {
			this.told.add(key);
			await this.send(form.thread, writtenMessage(item, written)).catch((e) =>
				this.log("bb Tasks: telling the thread its secrets are written failed", e),
			);
		}
		return written;
	}

	private async write(itemId: string, form: Stored) {
		await this.board.labelItem(itemId, secretFormLabels(form));
		if (form.state === "asking" || form.state === "waiting" || form.state === "submitted" || form.state === "written")
			this.watch(itemId, form.thread);
		else this.unwatch(itemId, form.thread);
	}

	private watch(itemId: string, thread: ThreadId) {
		for (const [t, ids] of this.watched) if (t !== thread && ids.delete(itemId) && !ids.size) this.watched.delete(t);
		let ids = this.watched.get(thread);
		if (!ids) this.watched.set(thread, (ids = new Set()));
		ids.add(itemId);
	}

	private unwatch(itemId: string, thread: ThreadId) {
		const ids = this.watched.get(thread);
		if (ids?.delete(itemId) && !ids.size) this.watched.delete(thread);
		this.timers.get(itemId)?.cancel();
		this.timers.delete(itemId);
	}

	/** One timer per item: at the form's deadline, or when an ask gives up. */
	private arm(itemId: string, thread: ThreadId, ms: number) {
		this.timers.get(itemId)?.cancel();
		this.timers.set(
			itemId,
			this.schedule(() => {
				this.timers.delete(itemId);
				void this.check(thread);
			}, ms),
		);
	}

	private exclusive<T>(thread: ThreadId, fn: () => Promise<T>): Promise<T> {
		const run = (this.locks.get(thread) ?? Promise.resolve()).then(fn, fn);
		const tail = run.catch(() => {});
		this.locks.set(thread, tail);
		void tail.then(() => {
			if (this.locks.get(thread) === tail) this.locks.delete(thread);
		});
		return run;
	}

	// ---- bb reads -----------------------------------------------------------------------------------

	private async listForms(thread: ThreadId): Promise<FormInteraction[]> {
		const list = (await this.sdk.threads.interactions.list({ threadId: thread })) as FormInteraction[];
		return Array.isArray(list) ? list.filter(isSecretForm) : [];
	}

	private async getInteraction(thread: ThreadId, interactionId: string): Promise<FormInteraction | null> {
		try {
			return (await this.sdk.threads.interactions.get({ threadId: thread, interactionId })) as FormInteraction;
		} catch (error) {
			if ((error as { status?: number }).status !== 404) throw error;
			return null;
		}
	}

	/** The thread's machine by name, for "written to <path> on laptop". */
	private async machineOf(thread: ThreadId, hostId?: string): Promise<string | null> {
		try {
			let id = hostId ?? null;
			if (!id) {
				const t = (await this.sdk.threads.get({ threadId: thread, include: "host" })) as {
					host?: { id?: string; name?: string } | null;
				};
				if (t.host?.name) return t.host.name;
				id = t.host?.id ?? null;
			}
			if (!id || !this.sdk.hosts) return null;
			const host = (await this.sdk.hosts.get({ hostId: id })) as { name?: string };
			return host.name ?? null;
		} catch (error) {
			this.log("bb Tasks: reading the thread's machine failed", error);
			return null;
		}
	}
}
