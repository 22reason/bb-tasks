import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AnswerRequest } from "../../server/board/board";
import {
	decodeSecretForm,
	SECRET_LABEL,
	SECRET_OVERWRITE_LABEL,
	overwriteAllowed,
	secretFormLabels,
} from "../../server/board/secret-labels";
import {
	ASK_AGAIN_MS,
	ASK_GIVES_UP_MS,
	CONFIRM_MS,
	REPORT_MS,
	reportMessage,
	type FormBoard,
	type FormInteraction,
	FORM_MS,
	formStatus,
	matchesItem,
	parseResult,
	CLOSED,
	reasonText,
	SecretForms,
	samePath,
	secretRequestCommand,
	secretRequestScript,
	writeFailureText,
} from "../../server/secret-form";
import type { Item, SecretAsk } from "../../shared/model";

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);
const WORKER = "thr_worker";
const ORCH = "thr_orch";
const PATH = "/Users/cjk/ws/thr_worker/.env";
/** Stand-ins for values. None may show up anywhere the plugin writes. */
const VALUE_A = "sk-live-VALUE-A-0001";
const VALUE_B = "sk-live-VALUE-B-0002";

const secret: SecretAsk = {
	names: ["PER9_TEST_A", "PER9_TEST_B"],
	writeEnv: ".env",
	purpose: "Test",
	thread: WORKER,
};

function form(over: Partial<FormInteraction> = {}): FormInteraction {
	return {
		id: "pint_1",
		threadId: WORKER,
		status: "pending",
		statusReason: null,
		createdAt: T0,
		expiresAt: T0 + FORM_MS,
		resolvedAt: null,
		origin: { kind: "plugin", pluginId: "secrets", rendererId: "secret-request" },
		payload: {
			kind: "plugin",
			data: {
				purpose: "Test",
				destination: { kind: "dotenv", path: PATH },
				fields: [
					{ name: "PER9_TEST_B", description: null },
					{ name: "PER9_TEST_A", description: null },
				],
				// Not in bb's payload today; here to prove the plugin never copies more than names and the path.
				values: { PER9_TEST_A: VALUE_A },
			},
		},
		resolution: null,
		...over,
	};
}

// ---- pure reads ------------------------------------------------------------------------------------

describe("matching a form to an item", () => {
	it("takes the secrets plugin's form in the requesting thread with exactly the item's names, in any order", () => {
		expect(matchesItem(form(), secret, WORKER)).toBe(true);
	});
	it("refuses other names, other threads and other plugins", () => {
		const fields = (names: string[]) =>
			form({
				payload: {
					kind: "plugin",
					data: { destination: { path: PATH }, fields: names.map((name) => ({ name, description: null })) },
				},
			});
		expect(matchesItem(fields(["PER9_TEST_A"]), secret, WORKER)).toBe(false);
		expect(matchesItem(fields(["PER9_TEST_A", "PER9_TEST_B", "OTHER"]), secret, WORKER)).toBe(false);
		expect(matchesItem(form({ threadId: "thr_other" }), secret, WORKER)).toBe(false);
		expect(
			matchesItem(form({ origin: { kind: "plugin", pluginId: "acme", rendererId: "secret-request" } }), secret, WORKER),
		).toBe(false);
		expect(matchesItem(form({ origin: { kind: "provider" } }), secret, WORKER)).toBe(false);
		expect(matchesItem(form({ payload: { kind: "plugin", data: null } }), secret, WORKER)).toBe(false);
	});
	it("checks the file when the item names one", () => {
		expect(matchesItem(form(), { ...secret, writeEnv: "./.env" }, WORKER)).toBe(true);
		expect(matchesItem(form(), { ...secret, writeEnv: PATH }, WORKER)).toBe(true);
		expect(matchesItem(form(), { ...secret, writeEnv: "config/.env" }, WORKER)).toBe(false);
		expect(matchesItem(form(), { ...secret, writeEnv: "/elsewhere/.env" }, WORKER)).toBe(false);
		expect(matchesItem(form(), { ...secret, writeEnv: null }, WORKER)).toBe(true);
	});
	it("reads a missing file as the .env its ask writes, not as any file", () => {
		const prod = form({
			payload: {
				kind: "plugin",
				data: {
					destination: { path: "/srv/prod.env" },
					fields: secret.names.map((name) => ({ name, description: null })),
				},
			},
		});
		expect(matchesItem(prod, { ...secret, writeEnv: null }, WORKER)).toBe(false);
		expect(matchesItem(prod, { ...secret, writeEnv: "/srv/prod.env" }, WORKER)).toBe(true);
	});
	it("compares paths the way bb resolves them", () => {
		expect(samePath("a/.env", "/x/a/.env")).toBe(true);
		expect(samePath(".env", "/x/a.env")).toBe(false);
		expect(samePath("/x/.env/", "/x/.env")).toBe(true);
	});
});

describe("a form's state", () => {
	it("maps bb's status and reason", () => {
		expect(formStatus(form())).toEqual({ state: "waiting", reason: null });
		expect(formStatus(form({ status: "resolving" }))).toEqual({ state: "waiting", reason: null });
		// bb resolves the form before the secrets plugin writes the file: submitted, not written.
		expect(formStatus(form({ status: "resolved", resolution: { kind: "plugin_submitted" } }))).toEqual({
			state: "submitted",
			reason: null,
		});
		expect(formStatus(form({ status: "interrupted", statusReason: "timeout" }))).toEqual({
			state: "expired",
			reason: "No one filled it in before it timed out",
		});
		expect(formStatus(form({ status: "interrupted", statusReason: "request-aborted" }))).toEqual({
			state: "cancelled",
			reason: "The command that opened it stopped",
		});
		expect(formStatus(form({ status: "interrupted", statusReason: "user" })).reason).toBe("You closed the form");
		expect(formStatus(form({ status: "resolved", resolution: { kind: "other" } })).state).toBe("cancelled");
	});
	it("keeps an unknown reason short and plain", () => {
		expect(reasonText("weird<script>")).toBe("The form closed (weirdscript)");
		expect(reasonText(null)).toBe("The form closed without values");
	});
});

describe("the command", () => {
	it("always names the env file, .env when the item has none", () => {
		expect(secretRequestCommand({ ...secret, writeEnv: null, purpose: null })).toBe(
			"bb secret request 'PER9_TEST_A' 'PER9_TEST_B' --write-env '.env'",
		);
	});
	it("chains bb Tasks' write check after the form, passing only the exit code and the --json line", () => {
		expect(secretRequestScript("5134", { ...secret, purpose: null })).toBe(
			`out=$(bb secret request 'PER9_TEST_A' 'PER9_TEST_B' --write-env '.env' --json); rc=$?; printf '%s\\n' "$out"; bb board-tasks secret-result '5134' --exit "$rc" --result "$out"`,
		);
	});
});

describe("the command's result", () => {
	it("reads names and the path on success", () => {
		expect(
			parseResult(0, `{"path":"${PATH}","names":["PER9_TEST_A","PER9_TEST_B"],"added":2,"updated":0,"unchanged":0}\n`),
		).toEqual({ ok: true, path: PATH, names: ["PER9_TEST_A", "PER9_TEST_B"] });
		expect(parseResult(0, undefined)).toEqual({ ok: true, path: null, names: null });
	});
	it("keeps only the error code on failure", () => {
		const envelope = JSON.stringify(
			{ ok: false, error: { code: "dotenv_write_conflict", message: `oops ${VALUE_A}` } },
			null,
			2,
		);
		const r = parseResult(1, envelope);
		expect(r).toEqual({ ok: false, code: "dotenv_write_conflict" });
		expect(JSON.stringify(r)).not.toContain("sk-live");
		expect(parseResult(1, "not json")).toEqual({ ok: false, code: null });
		expect(parseResult(0, envelope)).toEqual({ ok: false, code: "dotenv_write_conflict" });
	});
	it("words failures plainly", () => {
		expect(writeFailureText("dotenv_write_conflict")).toBe(
			"The file changed twice while bb wrote it, so bb wrote nothing",
		);
		expect(writeFailureText("weird<x>")).toBe("bb didn't write the file (weirdx)");
		expect(writeFailureText(null)).toBe("bb didn't write the file. The thread's output says why");
	});
});

describe("labels", () => {
	it("hold metadata only and round-trip", () => {
		const stored = {
			state: "written" as const,
			via: "thread" as const,
			thread: WORKER,
			request: "pint_1",
			chained: true,
			at: T0,
			expiresAt: null,
			reason: null,
			path: PATH,
			machine: "laptop",
			names: ["PER9_TEST_A", "not a name=VALUE", "PER9_TEST_B"],
		};
		const { set, unset } = secretFormLabels(stored);
		expect(Object.keys(set).every((k) => k.startsWith("secret."))).toBe(true);
		expect(unset.sort()).toEqual([SECRET_LABEL.expires, SECRET_LABEL.reason].sort());
		expect(set[SECRET_LABEL.chained]).toBe("1");
		expect(set[SECRET_LABEL.names]).toBe("PER9_TEST_A,PER9_TEST_B");
		expect(decodeSecretForm(set)).toEqual({ ...stored, names: ["PER9_TEST_A", "PER9_TEST_B"] });
	});
	it("ignore a missing or unknown state", () => {
		expect(decodeSecretForm({})).toBeNull();
		expect(decodeSecretForm({ [SECRET_LABEL.state]: "done", [SECRET_LABEL.thread]: WORKER })).toBeNull();
	});
});

// ---- a fake host filesystem, as bb 0.50.1's daemon answers --------------------------------------

const WS = "/Users/cjk/ws/thr_worker";
const STORAGE = "/Users/cjk/storage/thr_worker";

type Node = { kind: "file"; content: string; mode: number } | { kind: "dir" } | { kind: "symlink"; to: string } | { kind: "fifo" };
type FakeFs = ReturnType<typeof fakeFs>;

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const httpError = (status: number, code: string, message: string) =>
	Object.assign(new Error(`HTTP ${status}: ${message}`), { status, code });

/**
 * Paths -> nodes. list lstat's its path; read and write follow symlinks (realpath) and refuse a
 * real path outside rootPath; write takes expectedSha256 (null: must not exist) and mode.
 */
function fakeFs(init: Record<string, Node> = {}) {
	const nodes = new Map<string, Node>([
		["/Users", { kind: "dir" }],
		["/Users/cjk", { kind: "dir" }],
		["/Users/cjk/ws", { kind: "dir" }],
		[WS, { kind: "dir" }],
		["/Users/cjk/storage", { kind: "dir" }],
		[STORAGE, { kind: "dir" }],
		...Object.entries(init),
	]);
	const calls: { op: string; args: Record<string, unknown> }[] = [];
	const dirname = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
	/** realpath, component by component; a missing tail stays as written. */
	const real = (p: string): string => {
		let out = "";
		const parts = p.split("/").filter(Boolean);
		for (let i = 0, hops = 0; i < parts.length; i++) {
			let at = `${out}/${parts[i]}`;
			let n = nodes.get(at);
			while (n?.kind === "symlink") {
				if (++hops > 20) throw httpError(400, "invalid_path", "too many symlinks");
				at = n.to.startsWith("/") ? n.to : `${out}/${n.to}`;
				n = nodes.get(at);
			}
			out = at;
		}
		return out || "/";
	};
	const within = (root: string, p: string) => p.startsWith(`${root}/`);
	const sdk = {
		list: async (args: { hostId: string; path: string }) => {
			calls.push({ op: "list", args });
			const n = nodes.get(args.path);
			if (!n) return { files: [], truncated: false };
			if (n.kind === "symlink") throw httpError(400, "invalid_path", `Path "${args.path}" must not be a symlink`);
			if (n.kind !== "dir") throw httpError(400, "invalid_path", `Path "${args.path}" is not a directory`);
			const files = [...nodes.keys()].filter((k) => dirname(k) === args.path).map((k) => ({ name: k, path: k }));
			return { files, truncated: false };
		},
		read: async (args: { hostId: string; path: string; rootPath?: string }) => {
			calls.push({ op: "read", args });
			const r = real(args.path);
			const n = nodes.get(r);
			if (!n) throw httpError(404, "ENOENT", `Path does not exist: ${args.path}`);
			if (args.rootPath && !within(args.rootPath, r))
				throw httpError(400, "invalid_path", `Path "${args.path}" escapes read root`);
			if (n.kind === "dir") throw httpError(400, "invalid_path", "Path is a directory, not a file");
			if (n.kind !== "file") throw httpError(400, "invalid_path", "Path is not a regular file");
			return { content: n.content, contentEncoding: "utf8", sha256: sha(n.content), sizeBytes: n.content.length, path: args.path };
		},
		write: async (args: {
			hostId: string;
			path: string;
			rootPath?: string;
			content: string;
			expectedSha256?: string | null;
			mode?: number;
			createParents?: boolean;
		}) => {
			calls.push({ op: "write", args });
			const r = real(args.path);
			if (args.rootPath && !within(args.rootPath, r))
				throw httpError(400, "invalid_path", `Path "${args.path}" escapes write root`);
			if (!nodes.has(dirname(r))) throw httpError(404, "ENOENT", `Path does not exist: ${dirname(args.path)}`);
			const n = nodes.get(r);
			if (n?.kind === "dir") throw httpError(400, "invalid_path", "Path is a directory, not a file");
			const current = n?.kind === "file" ? sha(n.content) : null;
			if (args.expectedSha256 !== undefined && args.expectedSha256 !== current)
				return { outcome: "conflict", currentSha256: current };
			nodes.set(r, { kind: "file", content: args.content, mode: args.mode ?? 0o644 });
			return { outcome: "written", sha256: sha(args.content), sizeBytes: args.content.length };
		},
	};
	return {
		sdk,
		nodes,
		calls,
		file: (p: string) => {
			const n = nodes.get(p);
			return n?.kind === "file" ? n : null;
		},
	};
}

// ---- the follower, over a fake bb and a fake board ---------------------------------------------------

type Labels = Record<string, string>;
type FakeItem = { id: string; secret: SecretAsk; labels: Labels; status: Item["status"] };

const SUCCESS = (path = PATH, names = secret.names) =>
	JSON.stringify({ path, names, added: names.length, updated: 0, unchanged: 0 });

function harness(
	opts: {
		target?: string;
		items?: { id: string; secret: SecretAsk; labels?: Labels }[];
		fs?: FakeFs;
		/** The item root's host label. */
		hostLabel?: string;
		/** null: bb knows no workspace for the thread. */
		workspace?: string | null;
	} = {},
) {
	const fs = opts.fs ?? fakeFs();
	let now = T0;
	const items = new Map<string, FakeItem>(
		(opts.items ?? [{ id: "5134", secret }]).map((x) => [
			x.id,
			{ ...x, labels: { ...(x.labels ?? {}) }, status: { is: "waiting" } },
		]),
	);
	const writes: Labels[] = [];
	const answers: AnswerRequest[] = [];
	const sent: { thread: string; text: string }[] = [];
	const logs: string[] = [];
	const cancelled: string[] = [];
	const timers: { fn: () => void; at: number; live: boolean }[] = [];
	let interactions: FormInteraction[] = [];

	const view = (x: FakeItem): Item => {
		const f = decodeSecretForm(x.labels);
		return {
			id: x.id,
			number: Number(x.id) - 5000,
			project: null,
			task: { id: "5001", key: "PER-9", title: "Secrets" },
			ask: {
				kind: "secret",
				ask: "Add the test secrets",
				why: "",
				options: [],
				pick: null,
				steps: [],
				needsOutput: false,
				agentCanRun: false,
				evidence: [],
				secret: x.secret,
				details: null,
				legacy: false,
			},
			bb: null,
			secretForm: f ? { ...f, threadTitle: null } : null,
			secretOverwrite: overwriteAllowed(x.labels),
			materials: [],
			owner: { is: "orchestrator", slug: "per" },
			source: WORKER,
			target: opts.target ?? ORCH,
			dueAt: null,
			status: x.status,
			stopsWork: true,
			band: "stopped",
			snooze: null,
			snoozedNow: false,
			revision: 1,
			createdAt: T0,
			updatedAt: T0,
		};
	};
	const board: FormBoard = {
		now: () => now,
		item: (id) => {
			const x = items.get(id);
			if (!x) throw new Error("no item");
			return view(x);
		},
		openSecretItems: () => [...items.values()].filter((x) => x.status.is === "waiting").map(view),
		labelItem: async (id, l) => {
			const x = items.get(id)!;
			writes.push({ ...l.set });
			for (const k of l.unset) delete x.labels[k];
			Object.assign(x.labels, l.set);
		},
		answer: async (input) => {
			answers.push(input);
			items.get(input.id)!.status = { is: "with_agent", answer: null, delivery: null, claimedUntil: null };
		},
		hostLabel: () => opts.hostLabel ?? null,
	};
	const sdk = {
		threads: {
			get: async () => ({ id: WORKER, host: { id: "host_laptop" }, environmentId: "env_1" }),
			storageLocation: async () => ({ hostId: "host_laptop", storageRootPath: STORAGE }),
			interactions: {
				list: async () => interactions.filter((i) => i.status === "pending"),
				get: async ({ interactionId }: { interactionId: string }) => {
					const i = interactions.find((x) => x.id === interactionId);
					if (!i) throw Object.assign(new Error("not found"), { status: 404 });
					return i;
				},
				cancel: async ({ interactionId }: { interactionId: string }) => {
					cancelled.push(interactionId);
					const i = interactions.find((x) => x.id === interactionId)!;
					i.status = "interrupted";
					i.statusReason = "user";
					return i;
				},
			},
		},
		hosts: { get: async () => ({ id: "host_laptop", name: "laptop" }) },
		environments: {
			get: async () => ({ id: "env_1", hostId: "host_laptop", path: opts.workspace === undefined ? WS : opts.workspace }),
		},
		files: fs.sdk,
	};
	const forms = new SecretForms(
		sdk,
		board,
		async (thread, text) => {
			sent.push({ thread, text });
		},
		(message, error) => logs.push(`${message} ${error instanceof Error ? error.message : String(error ?? "")}`),
		(fn, ms) => {
			const t = { fn, at: now + ms, live: true };
			timers.push(t);
			return { cancel: () => (t.live = false) };
		},
	);
	const fire = async (ms: number) => {
		now += ms;
		for (const t of timers) if (t.live && t.at <= now) (t.live = false), t.fn();
		await new Promise((r) => setTimeout(r, 0));
	};
	return {
		forms,
		fs,
		writes,
		answers,
		/** Change the item's ask, as a filer editing it would. */
		setSecret: (next: SecretAsk, id = "5134") => {
			items.get(id)!.secret = next;
		},
		sent,
		logs,
		cancelled,
		item: (id = "5134") => board.item(id),
		labels: (id = "5134") => items.get(id)!.labels,
		state: (id = "5134") => decodeSecretForm(items.get(id)!.labels)?.state ?? null,
		setInteractions: (list: FormInteraction[]) => (interactions = list),
		/** Only the timers: what a restart has to rely on. */
		fire,
		/** The clock alone, no timers. */
		tick: (ms: number) => {
			now += ms;
		},
		/** The timers, then a look as a thread event would. */
		advance: async (ms: number) => {
			await fire(ms);
			await forms.check(WORKER);
		},
		/** The tail of the line the thread runs. */
		result: (exit: number, output?: string, id = "5134", thread: string | undefined = WORKER) =>
			forms.confirm({ itemId: id, thread, exit, output }),
		/** Everything the plugin wrote or said, to search for values. */
		everything: () => JSON.stringify({ writes, answers, sent, logs, items: [...items.values()] }),
	};
}

/** The form resolves with plugin_submitted; with a careless description holding a value. */
function submit(f: FormInteraction) {
	f.status = "resolved";
	f.resolvedAt = T0 + 30_000;
	f.resolution = {
		kind: "plugin_submitted",
		description: { title: "Provided", detail: VALUE_B, payload: { values: { PER9_TEST_B: VALUE_B } } },
	} as FormInteraction["resolution"];
}

/** Click, then the thread opens the form from bb Tasks' line: the usual path. */
async function asked(h: ReturnType<typeof harness>, id = "5134", f = form()) {
	await h.forms.request(id);
	h.setInteractions([f]);
	await h.forms.onPending(WORKER, f);
	return f;
}

const stored = (over: Partial<Parameters<typeof secretFormLabels>[0]>) =>
	secretFormLabels({
		state: "asking",
		via: "thread",
		thread: WORKER,
		request: null,
		chained: false,
		at: T0,
		expiresAt: null,
		reason: null,
		path: null,
		machine: null,
		names: secret.names,
		...over,
	}).set;

describe("Fill in secrets, through the thread", () => {
	it("asks the thread once, in the background, with the write check chained, then waits for the form", async () => {
		const h = harness();
		const r = await h.forms.request("5134");
		expect(r.form.state).toBe("asking");
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]!.thread).toBe(WORKER);
		expect(h.sent[0]!.text).toContain("run_in_background: true");
		expect(h.sent[0]!.text).toContain(secretRequestScript("5134", secret));
		expect(h.sent[0]!.text).toContain("item #134 (PER-9)");
		expect(h.state()).toBe("asking");
		await h.forms.request("5134");
		expect(h.sent).toHaveLength(1);
		await h.advance(ASK_AGAIN_MS + 1);
		await h.forms.request("5134");
		expect(h.sent).toHaveLength(2);
	});

	it("links the form opened on its ask as chained, and one it reuses as not", async () => {
		const h = harness();
		await asked(h);
		expect(h.item().secretForm).toMatchObject({ state: "waiting", request: "pint_1", chained: true });
		const g = harness();
		g.setInteractions([form()]);
		const r = await g.forms.request("5134");
		expect(g.sent).toHaveLength(0);
		expect(r.form).toMatchObject({ state: "waiting", request: "pint_1", chained: false, path: PATH });
	});

	it("links the form the thread opens, and closes a second one for the same item", async () => {
		const h = harness();
		const first = await asked(h);
		const second = form({ id: "pint_2" });
		h.setInteractions([first, second]);
		await h.forms.onPending(WORKER, second);
		expect(h.cancelled).toEqual(["pint_2"]);
		expect(h.item().secretForm?.request).toBe("pint_1");
	});

	it("leaves other plugins' forms and other threads alone", async () => {
		const h = harness();
		await h.forms.onPending(WORKER, form({ origin: { kind: "plugin", pluginId: "acme", rendererId: "x" } }));
		await h.forms.onPending("thr_other", form({ threadId: "thr_other" }));
		expect(h.writes).toHaveLength(0);
	});

	it("on cancel keeps the same item open, and Fill in secrets asks again", async () => {
		const h = harness();
		const f = await asked(h);
		f.status = "interrupted";
		f.statusReason = "request-aborted";
		f.resolvedAt = T0 + 5_000;
		await h.forms.check(WORKER);
		expect(h.item().secretForm).toMatchObject({ state: "cancelled", reason: "The command that opened it stopped" });
		expect(h.item().status.is).toBe("waiting");
		expect(h.answers).toHaveLength(0);
		h.setInteractions([]);
		await h.forms.request("5134");
		expect(h.sent).toHaveLength(2);
		expect(h.state()).toBe("asking");
	});

	it("expires at the form's deadline through one timer", async () => {
		const h = harness();
		const f = await asked(h);
		f.status = "interrupted";
		f.statusReason = "timeout";
		await h.advance(FORM_MS + 2_000);
		expect(h.item().secretForm).toMatchObject({ state: "expired", reason: "No one filled it in before it timed out" });
		expect(h.item().status.is).toBe("waiting");
	});

	it("gives up on an ask the thread never acted on, so the item can be retried", async () => {
		const h = harness();
		await h.forms.request("5134");
		await h.advance(ASK_GIVES_UP_MS + 1_000);
		expect(h.item().secretForm).toMatchObject({ state: "cancelled", reason: "The thread didn't open the form" });
	});

	it("on submit only waits: no answer and no message until bb's write is confirmed", async () => {
		const h = harness();
		const f = await asked(h);
		submit(f);
		await h.forms.check(WORKER);
		expect(h.item().secretForm).toMatchObject({ state: "submitted", request: "pint_1", path: PATH });
		expect(h.item().status.is).toBe("waiting");
		expect(h.answers).toHaveLength(0);
		expect(h.sent).toHaveLength(1);
		await h.forms.request("5134");
		expect(h.sent).toHaveLength(1);
	});

	it("submit, then the confirmed write: metadata, the secret_added answer and one line to the thread", async () => {
		const h = harness();
		const f = await asked(h);
		submit(f);
		await h.forms.check(WORKER);
		expect(await h.result(0, `${SUCCESS()}\n`)).toBe("bb Tasks: recorded that bb wrote the file.");
		expect(h.item().secretForm).toMatchObject({
			state: "written",
			names: ["PER9_TEST_A", "PER9_TEST_B"],
			path: PATH,
			machine: "laptop",
			request: "pint_1",
		});
		expect(h.answers).toEqual([
			{
				id: "5134",
				action: "secret_added",
				text: `PER9_TEST_A, PER9_TEST_B written to ${PATH} on laptop.`,
				clientId: "secret-pint_1",
			},
		]);
		expect(h.sent.slice(1)).toEqual([
			{
				thread: WORKER,
				text: `[bb-tasks] The user filled in PER9_TEST_A, PER9_TEST_B for item #134 (PER-9): bb wrote them to ${PATH} on laptop. Read them from that file; never print it.`,
			},
		]);
		for (const w of h.writes) expect(Object.keys(w).every((k) => k.startsWith("secret."))).toBe(true);
		expect(h.everything()).not.toContain("sk-live");
		await h.forms.check(WORKER);
		expect(h.answers).toHaveLength(1);
		expect(await h.result(0, SUCCESS())).toBe("bb Tasks: this item is done already.");
	});

	it("confirms a write that lands before bb Tasks saw the submit", async () => {
		const h = harness();
		const f = await asked(h);
		submit(f);
		await h.result(0, SUCCESS());
		expect(h.answers).toHaveLength(1);
		await h.forms.check(WORKER);
		expect(h.state()).toBe("written");
	});

	it("submit, then a failed write: no answer, the reason shows, and the same item asks again", async () => {
		const h = harness();
		const f = await asked(h);
		submit(f);
		await h.forms.check(WORKER);
		const envelope = JSON.stringify(
			{ ok: false, error: { code: "dotenv_write_conflict", message: "Dotenv file changed twice" } },
			null,
			2,
		);
		await h.result(1, envelope);
		expect(h.item().secretForm).toMatchObject({
			state: "failed",
			reason: "The file changed twice while bb wrote it, so bb wrote nothing",
		});
		expect(h.item().status.is).toBe("waiting");
		expect(h.answers).toHaveLength(0);
		expect(h.sent).toHaveLength(1);
		h.setInteractions([]);
		await h.forms.request("5134");
		expect(h.sent).toHaveLength(2);
		expect(h.state()).toBe("asking");
	});

	it("submit, then no word within the bound: unconfirmed and retryable, not failed", async () => {
		const h = harness();
		const f = await asked(h);
		submit(f);
		await h.forms.check(WORKER);
		await h.fire(CONFIRM_MS);
		expect(h.state()).toBe("submitted");
		await h.fire(31_000 + 1_000);
		expect(h.item().secretForm).toMatchObject({
			state: "unconfirmed",
			reason: "The thread never said whether bb wrote the file. Check the file, or fill it in again",
		});
		expect(h.answers).toHaveLength(0);
		// A late report of a real write still closes it.
		await h.result(0, SUCCESS());
		expect(h.state()).toBe("written");
	});

	it("leaves a closed form to bb's own reason", async () => {
		const h = harness();
		const f = await asked(h);
		f.status = "interrupted";
		f.statusReason = "user";
		await h.result(1, JSON.stringify({ ok: false, error: { code: "secret_request_cancelled" } }));
		expect(h.item().secretForm).toMatchObject({ state: "cancelled", reason: "You closed the form" });
	});

	it("ignores a failure report while the form is still open", async () => {
		const h = harness();
		await asked(h);
		expect(await h.result(1)).toContain("still open");
		expect(h.state()).toBe("waiting");
	});

	it("takes the write check only from the thread it asked, for the item's names and file", async () => {
		const h = harness();
		const f = await asked(h);
		submit(f);
		await h.forms.check(WORKER);
		await expect(h.result(0, SUCCESS(), "5134", "thr_other")).rejects.toThrow("from the thread");
		await expect(h.forms.confirm({ itemId: "5134", thread: undefined, exit: 0, output: SUCCESS() })).rejects.toThrow(
			"from the thread",
		);
		await expect(h.result(0, SUCCESS(PATH, ["OTHER"]))).rejects.toThrow("names");
		await expect(h.result(0, SUCCESS("/srv/prod.env"))).rejects.toThrow("env file");
		expect(h.state()).toBe("submitted");
		expect(h.answers).toHaveLength(0);
	});

	describe("a report bb Tasks can't tie to a submitted form changes nothing", () => {
		it("no form at all, no --result: the repro", async () => {
			const h = harness();
			await expect(h.result(0)).rejects.toThrow("no submitted form");
			expect(h.state()).toBeNull();
			expect(h.answers).toHaveLength(0);
		});
		it("asking, or the form still open", async () => {
			const h = harness();
			await h.forms.request("5134");
			await expect(h.result(0, SUCCESS())).rejects.toThrow("no submitted form");
			const f = form();
			h.setInteractions([f]);
			await h.forms.onPending(WORKER, f);
			await expect(h.result(0, SUCCESS())).rejects.toThrow("no submitted form");
			expect(h.state()).toBe("waiting");
			expect(h.answers).toHaveLength(0);
		});
		it("a form that closed without values", async () => {
			const h = harness();
			const f = await asked(h);
			f.status = "interrupted";
			f.statusReason = "user";
			await expect(h.result(0, SUCCESS())).rejects.toThrow("no submitted form");
			expect(h.answers).toHaveLength(0);
		});
		it("a submitted form but no --json line", async () => {
			const h = harness();
			const f = await asked(h);
			submit(f);
			await expect(h.result(0)).rejects.toThrow("--json line");
			await expect(h.result(0, "not json")).rejects.toThrow("--json line");
			expect(h.answers).toHaveLength(0);
		});
		it("after a reported failure", async () => {
			const h = harness();
			const f = await asked(h);
			submit(f);
			await h.result(1, JSON.stringify({ ok: false, error: { code: "dotenv_write_conflict" } }));
			await expect(h.result(0, SUCCESS())).rejects.toThrow("no submitted form");
			expect(h.state()).toBe("failed");
		});
	});

	it("a form bb Tasks didn't open: asks the thread once to report, waits longer, then says unconfirmed", async () => {
		const h = harness();
		const f = form();
		// The thread opened it on its own, with bb's secrets skill.
		h.setInteractions([f]);
		await h.forms.onPending(WORKER, f);
		expect(h.item().secretForm).toMatchObject({ state: "waiting", chained: false });
		submit(f);
		await h.forms.check(WORKER);
		await h.forms.check(WORKER);
		expect(h.sent).toEqual([{ thread: WORKER, text: reportMessage(h.item()) }]);
		expect(h.sent[0]!.text).toContain(
			"bb board-tasks secret-result '5134' --exit <exit code> --result '<that JSON line>'",
		);
		await h.fire(CONFIRM_MS + 1_000);
		expect(h.state()).toBe("submitted");
		await h.fire(REPORT_MS);
		expect(h.item().secretForm).toMatchObject({ state: "unconfirmed" });
		expect(h.answers).toHaveLength(0);
	});

	it("a form bb Tasks didn't open, reported by the thread: written", async () => {
		const h = harness();
		const f = form();
		h.setInteractions([f]);
		await h.forms.request("5134");
		submit(f);
		await h.forms.check(WORKER);
		await h.result(0, SUCCESS());
		expect(h.state()).toBe("written");
		expect(h.answers).toHaveLength(1);
	});

	it("doesn't tell the thread twice when it is the one the answer goes to", async () => {
		const h = harness({ target: WORKER });
		const f = await asked(h);
		submit(f);
		await h.result(0, SUCCESS());
		expect(h.answers).toHaveLength(1);
		expect(h.sent).toHaveLength(1);
	});

	it("re-arms the deadlines on start", async () => {
		const h = harness();
		Object.assign(h.labels(), stored({ state: "asking" }));
		await h.forms.reconcile();
		expect(h.state()).toBe("asking");
		await h.fire(ASK_GIVES_UP_MS + 1_000);
		expect(h.state()).toBe("cancelled");
	});

	it("re-arms the write check on start", async () => {
		const h = harness();
		h.setInteractions([form({ status: "resolved", resolution: { kind: "plugin_submitted" } })]);
		Object.assign(h.labels(), stored({ state: "submitted", request: "pint_1", chained: true, path: PATH }));
		await h.forms.reconcile();
		expect(h.state()).toBe("submitted");
		await h.fire(CONFIRM_MS + 1_000);
		expect(h.state()).toBe("unconfirmed");
	});

	it("finishes a written form whose answer didn't land, on start", async () => {
		const h = harness();
		Object.assign(
			h.labels(),
			stored({ state: "written", request: "pint_1", chained: true, path: PATH, machine: "laptop" }),
		);
		await h.forms.reconcile();
		expect(h.answers).toHaveLength(1);
	});

	it("refuses items that aren't secret requests or are answered", async () => {
		const h = harness();
		await expect(h.forms.request("nope")).rejects.toThrow();
		const f = await asked(h);
		submit(f);
		await h.result(0, SUCCESS());
		await expect(h.forms.request("5134")).rejects.toThrow("answered already");
	});
});

describe("two items on one thread", () => {
	const A = { id: "5201", secret: { ...secret, writeEnv: null } };
	const B = { id: "5202", secret: { ...secret, writeEnv: "/srv/prod.env" } };
	const formFor = (id: string, path: string) =>
		form({
			id,
			payload: {
				kind: "plugin",
				data: { destination: { path }, fields: secret.names.map((name) => ({ name, description: null })) },
			},
		});

	for (const order of ["A first", "B first"] as const)
		it(`each takes the form for its own file, and neither closes the other's (${order})`, async () => {
			const h = harness({ items: [A, B] });
			await h.forms.request(A.id);
			await h.forms.request(B.id);
			const fa = formFor("pint_A", PATH);
			const fb = formFor("pint_B", "/srv/prod.env");
			const both = order === "A first" ? [fa, fb] : [fb, fa];
			const seen: FormInteraction[] = [];
			for (const f of both) {
				seen.push(f);
				h.setInteractions([...seen]);
				await h.forms.onPending(WORKER, f);
			}
			expect(h.cancelled).toEqual([]);
			expect(h.item(A.id).secretForm).toMatchObject({ state: "waiting", request: "pint_A", path: PATH });
			expect(h.item(B.id).secretForm).toMatchObject({ state: "waiting", request: "pint_B", path: "/srv/prod.env" });
		});

	it("a form two items could both take goes to one of them and is never closed", async () => {
		const C = { id: "5203", secret: { ...secret, writeEnv: ".env" } };
		const h = harness({ items: [A, C] });
		await h.forms.request(A.id);
		await h.forms.request(C.id);
		const f1 = formFor("pint_1", PATH);
		const f2 = formFor("pint_2", PATH);
		h.setInteractions([f1]);
		await h.forms.onPending(WORKER, f1);
		h.setInteractions([f1, f2]);
		await h.forms.onPending(WORKER, f2);
		expect(h.cancelled).toEqual([]);
		expect(new Set([h.item(A.id).secretForm?.request, h.item(C.id).secretForm?.request])).toEqual(
			new Set(["pint_1", "pint_2"]),
		);
	});

	it("one form shared by two items: the line's report finishes both, and nobody is asked to report", async () => {
		const C = { id: "5203", secret: { ...secret, writeEnv: ".env" } };
		const h = harness({ items: [A, C] });
		const f = await asked(h, A.id, formFor("pint_1", PATH));
		await h.forms.request(C.id); // reuses A's open form
		expect(h.item(C.id).secretForm).toMatchObject({ request: "pint_1", chained: false });
		submit(f);
		await h.forms.check(WORKER);
		expect(h.sent.map((m) => m.text).some((t) => t.includes("didn't open that form"))).toBe(false);
		await h.result(0, SUCCESS(), A.id);
		expect(h.item(A.id).secretForm?.state).toBe("written");
		expect(h.item(C.id).secretForm?.state).toBe("written");
		expect(h.answers.map((a) => a.id).sort()).toEqual([A.id, C.id]);
	});
});

describe("the Inbox input", () => {
	/** Every place the plugin wrote or said something, plus what it threw. */
	const leaks = (h: ReturnType<typeof harness>, thrown: string[] = []) =>
		[h.everything(), ...thrown].filter((x) => x.includes(VALUE_A) || x.includes(VALUE_B));
	const values = { PER9_TEST_A: VALUE_A, PER9_TEST_B: VALUE_B };
	const message = async (p: Promise<unknown>) => {
		try {
			await p;
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error("expected a refusal");
	};
	const opened = async (h: ReturnType<typeof harness>, id = "5134") => {
		const r = await h.forms.openInput(id);
		if (r.via !== "inbox") throw new Error("expected the Inbox input");
		return r;
	};

	it("opens with names, path and machine from the item, and a nonce only the answer carries", async () => {
		const h = harness();
		const r = await opened(h);
		expect(r.session).toMatchObject({
			names: ["PER9_TEST_A", "PER9_TEST_B"],
			path: `${WS}/.env`,
			machine: "laptop",
			overwrite: false,
			expiresAt: T0 + FORM_MS,
		});
		expect(r.session.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(r.form).toMatchObject({ state: "waiting", via: "inbox", path: `${WS}/.env`, machine: "laptop" });
		expect(h.everything()).not.toContain(r.session.nonce);
		expect(h.sent).toHaveLength(0);
	});

	it("writes the file with mode 600 under the workspace root, answers the item and tells the thread names only", async () => {
		const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: "# keep\nOTHER=1\n", mode: 0o644 } });
		const h = harness({ fs });
		const r = await opened(h);
		const out = await h.forms.saveInput("5134", r.session.nonce, values);
		expect(out.form).toMatchObject({ state: "written", via: "inbox", path: `${WS}/.env`, machine: "laptop" });
		const file = fs.file(`${WS}/.env`)!;
		expect(file.content).toBe(`# keep\nOTHER=1\nPER9_TEST_A='${VALUE_A}'\nPER9_TEST_B='${VALUE_B}'\n`);
		expect(file.mode).toBe(0o600);
		const write = fs.calls.find((c) => c.op === "write")!.args;
		expect(write).toMatchObject({ rootPath: WS, createParents: false, mode: 0o600, expectedSha256: sha("# keep\nOTHER=1\n") });
		expect(h.answers).toEqual([
			{
				id: "5134",
				action: "secret_added",
				text: `PER9_TEST_A, PER9_TEST_B written to ${WS}/.env on laptop.`,
				clientId: expect.stringMatching(/^secret-in_[0-9a-f]{16}$/),
			},
		]);
		expect(h.sent).toEqual([
			{ thread: WORKER, text: expect.stringContaining(`bb Tasks wrote them to ${WS}/.env on laptop`) },
		]);
		// Values reach files.write and nothing else; nothing reads the file back after the write.
		expect(leaks(h)).toEqual([]);
		expect(fs.calls.map((c) => c.op)).toEqual(["list", "read", "list", "read", "write"]);
	});

	it("creates a missing file in an existing folder", async () => {
		const fs = fakeFs();
		const h = harness({ fs });
		const r = await opened(h);
		await h.forms.saveInput("5134", r.session.nonce, values);
		expect(fs.file(`${WS}/.env`)?.content).toBe(`PER9_TEST_A='${VALUE_A}'\nPER9_TEST_B='${VALUE_B}'\n`);
		expect(fs.calls.find((c) => c.op === "write")!.args.expectedSha256).toBeNull();
	});

	describe("paths", () => {
		const at = (writeEnv: string | null) => ({ id: "5134", secret: { ...secret, writeEnv } });

		it("takes a path relative to the workspace, or an absolute one inside the workspace or storage", async () => {
			for (const [writeEnv, path, root] of [
				["config/.env.local", `${WS}/config/.env.local`, WS],
				[`${STORAGE}/secrets.env`, `${STORAGE}/secrets.env`, STORAGE],
				[`${WS}/./.env`, `${WS}/.env`, WS],
			] as const) {
				const fs = fakeFs({ [`${WS}/config`]: { kind: "dir" } });
				const h = harness({ fs, items: [at(writeEnv)] });
				const r = await opened(h);
				expect(r.session.path).toBe(path);
				await h.forms.saveInput("5134", r.session.nonce, values);
				expect(fs.calls.find((c) => c.op === "write")!.args).toMatchObject({ path, rootPath: root });
			}
		});

		it("refuses .., ~, paths outside both folders, and a folder itself", async () => {
			for (const [writeEnv, words] of [
				["../other/.env", /can't use \.\./],
				[`${WS}/../thr_other/.env`, /can't use \.\./],
				["~/.env", /isn't one bb Tasks can use/],
				["/etc/hosts", /outside the thread's workspace and storage folder/],
				["/Users/cjk/ws/thr_worker2/.env", /outside/],
				[WS, /outside/],
				[".", /has to name a file in the workspace/],
			] as const) {
				const h = harness({ items: [at(writeEnv)] });
				expect(await message(h.forms.openInput("5134"))).toMatch(words);
				expect(h.state()).toBeNull();
			}
		});

		it("refuses a folder link that leads outside the root, at open and at write", async () => {
			const link = { [`${WS}/linked`]: { kind: "symlink", to: "/Users/cjk/elsewhere" }, "/Users/cjk/elsewhere": { kind: "dir" } } as const;
			for (const fs of [fakeFs(link), fakeFs({ ...link, "/Users/cjk/elsewhere/.env": { kind: "file", content: "X=1\n", mode: 0o600 } })])
				expect(await message(harness({ fs, items: [at("linked/.env")] }).forms.openInput("5134"))).toMatch(
					/leads outside the thread's folders/,
				);
			// The folder is swapped for a link after the input opened.
			const fs = fakeFs({ [`${WS}/linked`]: { kind: "dir" }, "/Users/cjk/elsewhere": { kind: "dir" } });
			const h = harness({ fs, items: [at("linked/.env")] });
			const r = await opened(h);
			fs.nodes.set(`${WS}/linked`, { kind: "symlink", to: "/Users/cjk/elsewhere" });
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/leads outside the thread's folders/);
			expect(fs.nodes.has("/Users/cjk/elsewhere/.env")).toBe(false);
			expect(h.item().secretForm?.state).toBe("failed");
		});

		it("refuses a missing folder at open: bb Tasks never creates one", async () => {
			const h = harness({ items: [at("nope/.env")] });
			expect(await message(h.forms.openInput("5134"))).toBe(
				`The folder for ${WS}/nope/.env doesn't exist on laptop. bb Tasks doesn't create folders.`,
			);
		});

		it("lets the thread's own form take an item whose Inbox input closed", async () => {
			const h = harness();
			const r = await opened(h);
			await h.forms.cancelInput("5134", r.session.nonce);
			const f = form({ id: "pint_after" });
			h.setInteractions([f]);
			await h.forms.onPending(WORKER, f);
			expect(h.item().secretForm).toMatchObject({ state: "waiting", via: "thread", request: "pint_after" });
		});

		it("opens bb's form in the thread when bb knows no workspace, and only then", async () => {
			const h = harness({ workspace: null });
			const r = await h.forms.openInput("5134");
			expect(r.via).toBe("thread");
			expect(h.state()).toBe("asking");
			expect(h.sent[0]!.text).toContain("bb secret request");
			// An absolute path in storage doesn't need the workspace.
			const s = harness({ workspace: null, items: [at(`${STORAGE}/a.env`)] });
			expect((await s.forms.openInput("5134")).via).toBe("inbox");
		});

		it("refuses an item whose host label names another machine", async () => {
			const h = harness({ hostLabel: "desktop" });
			expect(await message(h.forms.openInput("5134"))).toMatch(/names desktop, but its thread runs on laptop/);
			expect((await harness({ hostLabel: "LAPTOP" }).forms.openInput("5134")).via).toBe("inbox");
		});
	});

	describe("symlinks and odd files", () => {
		it("refuses a symlinked env file, even one pointing inside the workspace", async () => {
			const fs = fakeFs({
				[`${WS}/.env`]: { kind: "symlink", to: `${WS}/.env.shared` },
				[`${WS}/.env.shared`]: { kind: "file", content: "X=1\n", mode: 0o600 },
			});
			const h = harness({ fs });
			expect(await message(h.forms.openInput("5134"))).toMatch(/is a symlink\. bb Tasks never writes through one/);
			expect(fs.calls.some((c) => c.op === "read")).toBe(false);
		});

		it("refuses at save when the file became a symlink after the input opened", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			fs.nodes.set(`${WS}/.env.shared`, { kind: "file", content: "X=1\n", mode: 0o600 });
			fs.nodes.set(`${WS}/.env`, { kind: "symlink", to: `${WS}/.env.shared` });
			const thrown = await message(h.forms.saveInput("5134", r.session.nonce, values));
			expect(thrown).toMatch(/is a symlink/);
			expect(fs.file(`${WS}/.env.shared`)!.content).toBe("X=1\n");
			expect(h.item().secretForm).toMatchObject({ state: "failed", reason: expect.stringMatching(/symlink/) });
			expect(h.answers).toHaveLength(0);
			expect(leaks(h, [thrown])).toEqual([]);
		});

		it("refuses a folder or a FIFO at the path", async () => {
			for (const node of [{ kind: "dir" }, { kind: "fifo" }] as Node[]) {
				const fs = fakeFs({ [`${WS}/.env`]: node, [`${WS}/.env/x`]: { kind: "file", content: "", mode: 0o600 } });
				if (node.kind === "fifo") fs.nodes.delete(`${WS}/.env/x`);
				expect(await message(harness({ fs }).forms.openInput("5134"))).toMatch(/isn't a regular file/);
			}
		});
	});

	describe("overwrite", () => {
		const existing = "# top\nPER9_TEST_A=old # note\nOTHER='x'\n";

		it("refuses to open when a declared name already has a line and the item doesn't ask to replace it", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: existing, mode: 0o600 } });
			const h = harness({ fs });
			expect(await message(h.forms.openInput("5134"))).toBe(
				`${WS}/.env already sets PER9_TEST_A, and this item doesn't ask to replace it.`,
			);
		});

		it("counts a line it can't classify as set: a stray \\r before the name refuses without the label", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: "X=1\rPER9_TEST_A=old\n", mode: 0o600 } });
			expect(await message(harness({ fs }).forms.openInput("5134"))).toMatch(/already sets PER9_TEST_A/);
			const h = harness({ fs, items: [{ id: "5134", secret, labels: { [SECRET_OVERWRITE_LABEL]: "yes" } }] });
			const r = await opened(h);
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/can't replace it safely/);
			expect(fs.file(`${WS}/.env`)!.content).toBe("X=1\rPER9_TEST_A=old\n");
		});

		it("refuses at save when the line appeared after the input opened", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			fs.nodes.set(`${WS}/.env`, { kind: "file", content: "PER9_TEST_B=someone\n", mode: 0o600 });
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/already sets PER9_TEST_B/);
			expect(fs.file(`${WS}/.env`)!.content).toBe("PER9_TEST_B=someone\n");
		});

		it("with overwrite, replaces lines in place and keeps every other line and comment", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: existing, mode: 0o644 } });
			const h = harness({ fs, items: [{ id: "5134", secret, labels: { [SECRET_OVERWRITE_LABEL]: "yes" } }] });
			const r = await opened(h);
			expect(r.session).toMatchObject({ overwrite: true, replaces: ["PER9_TEST_A"] });
			await h.forms.saveInput("5134", r.session.nonce, values);
			expect(fs.file(`${WS}/.env`)!.content).toBe(
				`# top\nPER9_TEST_A='${VALUE_A}' # note\nOTHER='x'\nPER9_TEST_B='${VALUE_B}'\n`,
			);
		});

		it("refuses a file that sets a name twice, overwrite or not", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: "PER9_TEST_A=1\nPER9_TEST_A=2\n", mode: 0o600 } });
			const h = harness({ fs, items: [{ id: "5134", secret, labels: { [SECRET_OVERWRITE_LABEL]: "yes" } }] });
			const r = await opened(h);
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/sets PER9_TEST_A more than once/);
		});

		it("reads only the label value yes as overwrite", async () => {
			for (const value of ["true", "YES", "1", "yes ", ""]) {
				const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: existing, mode: 0o600 } });
				const h = harness({ fs, items: [{ id: "5134", secret, labels: { [SECRET_OVERWRITE_LABEL]: value } }] });
				expect(h.item().secretOverwrite).toBe(false);
				expect(await message(h.forms.openInput("5134"))).toMatch(/already sets PER9_TEST_A/);
			}
		});

		it("comes from the item, never the caller: saveInput has no way to ask for it", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: existing, mode: 0o600 } });
			const h = harness({ fs });
			expect(await message(h.forms.openInput("5134"))).toMatch(/already sets/);
			expect(h.forms.saveInput.length).toBe(3);
		});

		it("survives the plugin's own label writes: cancel, expiry and a retry leave it in place", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: existing, mode: 0o600 } });
			const h = harness({ fs, items: [{ id: "5134", secret, labels: { [SECRET_OVERWRITE_LABEL]: "yes" } }] });
			const first = await opened(h);
			await h.forms.cancelInput("5134", first.session.nonce);
			expect(h.state()).toBe("cancelled");
			expect(h.labels()[SECRET_OVERWRITE_LABEL]).toBe("yes");
			await opened(h);
			await h.fire(FORM_MS + 1000);
			expect(h.state()).toBe("expired");
			expect(h.labels()[SECRET_OVERWRITE_LABEL]).toBe("yes");
			await h.forms.request("5134");
			expect(h.state()).toBe("asking");
			expect(h.labels()[SECRET_OVERWRITE_LABEL]).toBe("yes");
			const retry = await opened(h);
			expect(retry.session.overwrite).toBe(true);
			await h.forms.saveInput("5134", retry.session.nonce, values);
			expect(h.state()).toBe("written");
			expect(h.labels()[SECRET_OVERWRITE_LABEL]).toBe("yes");
			// No write the plugin made named it, to set or to clear.
			for (const w of h.writes) expect(Object.keys(w)).not.toContain(SECRET_OVERWRITE_LABEL);
			const own = secretFormLabels(decodeSecretForm(h.labels())!);
			expect([...Object.keys(own.set), ...own.unset]).not.toContain(SECRET_OVERWRITE_LABEL);
		});

		it("refuses a save when the label changed while the input was open", async () => {
			const fs = fakeFs({ [`${WS}/.env`]: { kind: "file", content: existing, mode: 0o600 } });
			const h = harness({ fs, items: [{ id: "5134", secret, labels: { [SECRET_OVERWRITE_LABEL]: "yes" } }] });
			const r = await opened(h);
			delete h.labels()[SECRET_OVERWRITE_LABEL];
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/item changed/);
			expect(fs.file(`${WS}/.env`)!.content).toBe(existing);
		});
	});

	describe("sessions", () => {
		it("takes a nonce once: a replay, a made-up nonce and another item's nonce change nothing", async () => {
			const fs = fakeFs();
			const B = { id: "5135", secret: { ...secret, writeEnv: "b.env" } };
			const h = harness({ fs, items: [{ id: "5134", secret }, B] });
			const a = await opened(h);
			const b = await opened(h, B.id);
			expect(await message(h.forms.saveInput("5134", b.session.nonce, values))).toBe(CLOSED);
			// That try used b's nonce up.
			expect(await message(h.forms.saveInput(B.id, b.session.nonce, values))).toBe(CLOSED);
			expect(await message(h.forms.saveInput("5134", "A".repeat(43), values))).toBe(CLOSED);
			expect(await message(h.forms.saveInput("5134", "not a nonce", values))).toBe(CLOSED);
			await h.forms.saveInput("5134", a.session.nonce, values);
			expect(await message(h.forms.saveInput("5134", a.session.nonce, values))).toBe(CLOSED);
			expect(fs.calls.filter((c) => c.op === "write")).toHaveLength(1);
			expect(fs.file(`${WS}/b.env`)).toBeNull();
		});

		it("a second click ends the first input", async () => {
			const h = harness();
			const first = await opened(h);
			const second = await opened(h);
			expect(await message(h.forms.saveInput("5134", first.session.nonce, values))).toBe(CLOSED);
			await h.forms.saveInput("5134", second.session.nonce, values);
			expect(h.state()).toBe("written");
		});

		it("expires 10 minutes after the click; the item waits and opens again", async () => {
			const h = harness();
			const r = await opened(h);
			await h.fire(FORM_MS + 1000);
			expect(h.item().secretForm).toMatchObject({ state: "expired", reason: "The input timed out before you saved" });
			expect(h.item().status.is).toBe("waiting");
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toBe(CLOSED);
			const again = await opened(h);
			await h.forms.saveInput("5134", again.session.nonce, values);
			expect(h.state()).toBe("written");
		});

		it("refuses a save that arrives after the deadline, before the timer ran", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			h.tick(FORM_MS);
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toBe(
				"The input expired. Nothing was written. Fill in secrets opens a new one.",
			);
			expect(h.state()).toBe("expired");
			expect(fs.calls.some((c) => c.op === "write")).toBe(false);
		});

		it("cancel closes the input, keeps the item retryable, and ignores a stale nonce", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			expect((await h.forms.cancelInput("5134", r.session.nonce)).form).toMatchObject({
				state: "cancelled",
				reason: "You closed the input",
			});
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toBe(CLOSED);
			expect((await h.forms.cancelInput("5134", r.session.nonce)).form?.state).toBe("cancelled");
			const again = await opened(h);
			await h.forms.saveInput("5134", again.session.nonce, values);
			expect(h.state()).toBe("written");
			expect(fs.calls.filter((c) => c.op === "write")).toHaveLength(1);
		});

		it("a restart closes inputs the labels still show as open", async () => {
			const h = harness();
			await opened(h);
			const labels = { ...h.labels() };
			const fresh = harness();
			Object.assign(fresh.labels(), labels);
			await fresh.forms.reconcile();
			expect(fresh.item().secretForm).toMatchObject({ state: "cancelled", reason: expect.stringMatching(/restarted/) });
		});

		it("the thread's form route ends an open input", async () => {
			const h = harness();
			const r = await opened(h);
			await h.forms.request("5134");
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toBe(CLOSED);
		});
	});

	describe("what a save may write", () => {
		it("writes only the item's names: extra names refuse, nothing is written", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			const thrown = await message(
				h.forms.saveInput("5134", r.session.nonce, { ...values, PATH: "/tmp/evil", OTHER_TOKEN: VALUE_A }),
			);
			expect(thrown).toBe("The input sent names this item doesn't ask for. Nothing was written.");
			expect(fs.calls.some((c) => c.op === "write")).toBe(false);
			expect(h.item().secretForm?.state).toBe("failed");
			expect(leaks(h, [thrown])).toEqual([]);
		});

		it("refuses a value no env reader would read back exactly, naming the variable only", async () => {
			const fill = "PER9_TEST_B. Nothing was written.";
			const fallback = "Use bb's form in the thread for it. Nothing was written.";
			for (const [bad, words] of [
				[{ PER9_TEST_A: VALUE_A }, `Fill in ${fill}`],
				[{ ...values, PER9_TEST_B: "" }, `Fill in ${fill}`],
				[{ ...values, PER9_TEST_B: `${VALUE_B}\nINJECTED=1` }, fallback],
				[{ ...values, PER9_TEST_B: `${VALUE_B}$HOME` }, fallback],
				[{ ...values, PER9_TEST_B: `${VALUE_B}'s\\` }, fallback],
			] as const) {
				const fs = fakeFs();
				const h = harness({ fs });
				const r = await opened(h);
				const thrown = await message(h.forms.saveInput("5134", r.session.nonce, bad));
				expect(thrown).toMatch(/^(Fill in )?PER9_TEST_B[ .]/);
				expect(thrown.endsWith(words)).toBe(true);
				expect(fs.calls.some((c) => c.op === "write")).toBe(false);
				expect(h.item().secretForm?.state).toBe("failed");
				expect(leaks(h, [thrown])).toEqual([]);
			}
		});

		it("refuses when the item changed while the input was open", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			h.setSecret({ ...secret, writeEnv: `${STORAGE}/moved.env` });
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/item changed/);
			expect(fs.calls.some((c) => c.op === "write")).toBe(false);
		});

		it("refuses an item that's answered already", async () => {
			const h = harness();
			const r = await opened(h);
			await h.forms.saveInput("5134", r.session.nonce, values);
			expect(await message(h.forms.openInput("5134"))).toMatch(/answered already/);
		});
	});

	describe("confirming the write", () => {
		it("reads a concurrent change as failed, with nothing written", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			const write = fs.sdk.write;
			fs.sdk.write = async (args) => {
				fs.nodes.set(`${WS}/.env`, { kind: "file", content: "RACE=1\n", mode: 0o600 });
				return write(args);
			};
			const thrown = await message(h.forms.saveInput("5134", r.session.nonce, values));
			expect(thrown).toMatch(/changed while bb Tasks wrote it\. Nothing was written/);
			expect(fs.file(`${WS}/.env`)!.content).toBe("RACE=1\n");
			expect(h.item().secretForm?.state).toBe("failed");
			expect(h.answers).toHaveLength(0);
		});

		it("doesn't count a write whose sha256 isn't the content bb Tasks built", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			fs.sdk.write = async () => ({ outcome: "written", sha256: sha("something else"), sizeBytes: 1 });
			expect(await message(h.forms.saveInput("5134", r.session.nonce, values))).toMatch(/didn't confirm what it wrote/);
			expect(h.answers).toHaveLength(0);
			expect(h.item().status.is).toBe("waiting");
		});

		it("keeps a host error's words out of the logs and the answer", async () => {
			const fs = fakeFs();
			const h = harness({ fs });
			const r = await opened(h);
			fs.sdk.write = async () => {
				throw Object.assign(new Error(`socket closed while sending ${VALUE_A}`), { status: 502 });
			};
			const thrown = await message(h.forms.saveInput("5134", r.session.nonce, values));
			expect(thrown).toMatch(/bb couldn't write .*Nothing was written/);
			expect(leaks(h, [thrown])).toEqual([]);
		});
	});
});
