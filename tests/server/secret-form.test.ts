// Fill in secrets end to end in bb's fake host, against the local OB. bb Tasks' Inbox input:
// sessions, refusals and the write into a fake host file, with OB holding labels and the answer
// only. bb's form in the thread (the fallback): the click asks the worker, bb's interaction
// events move the item through waiting, cancelled and written. No value goes anywhere but the file.
import { createHash } from "node:crypto";
import { createFakePluginHost, type FakePluginHarness, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import plugin from "../../server";
import { ObClient } from "../../server/board/client";
import { CHANNEL, encodeAskText, LABEL } from "../../server/board/vocab";
import type { FormInteraction } from "../../server/secret-form";
import { type RpcContract, rpcContract } from "../../shared/contract";
import type { Item } from "../../shared/model";
import { boardName, fileTask, ob, until, who } from "./helpers";

type Out<K extends keyof RpcContract> = z.output<RpcContract[K]["output"]>;
let h: FakePluginHarness;
let client: ObClient;
const sends: { threadId: string; text: string }[] = [];
const interactions: FormInteraction[] = [];
const PATH = "/Users/cjk/ws/thr_w1/.env";
const VALUE = "sk-live-NEVER-STORED";
const WS = "/Users/cjk/ws/thr_w1";
const STORAGE = "/Users/cjk/storage/thr_w1";
/** Dummy values for the Inbox input. */
const DUMMY_A = "dummy-PER9-server-aaaa";
const DUMMY_B = "dummy-PER9-server-bbbb";

/** The thread's machine as bb's host daemon answers file calls (lstat in list, realpath + root in read and write). */
const files = new Map<string, { kind: "file"; content: string; mode: number } | { kind: "symlink"; to: string }>();
const fileCalls: { op: string; args: Record<string, unknown> }[] = [];
const sha = (x: string) => createHash("sha256").update(x, "utf8").digest("hex");
const httpError = (status: number, message: string) => Object.assign(new Error(`HTTP ${status}: ${message}`), { status });
const realOf = (p: string) => {
	const n = files.get(p);
	return n?.kind === "symlink" ? (n.to.startsWith("/") ? n.to : `${p.slice(0, p.lastIndexOf("/"))}/${n.to}`) : p;
};
const DIRS = new Set([WS, STORAGE]);
const fakeFiles = {
	list: async (args: { path: string }) => {
		fileCalls.push({ op: "list", args });
		const n = files.get(args.path);
		if (DIRS.has(args.path) || !n) return { files: [], truncated: false };
		if (n.kind === "symlink") throw httpError(400, `Path "${args.path}" must not be a symlink`);
		throw httpError(400, `Path "${args.path}" is not a directory`);
	},
	read: async (args: { path: string; rootPath?: string }) => {
		fileCalls.push({ op: "read", args });
		const r = realOf(args.path);
		const n = files.get(r);
		if (!n || n.kind !== "file") throw httpError(404, `Path does not exist: ${args.path}`);
		if (args.rootPath && !r.startsWith(`${args.rootPath}/`)) throw httpError(400, `Path "${args.path}" escapes read root`);
		return { content: n.content, contentEncoding: "utf8", sha256: sha(n.content), sizeBytes: n.content.length, path: args.path };
	},
	write: async (args: { path: string; rootPath?: string; content: string; expectedSha256?: string | null; mode?: number }) => {
		fileCalls.push({ op: "write", args });
		const r = realOf(args.path);
		if (args.rootPath && !r.startsWith(`${args.rootPath}/`)) throw httpError(400, `Path "${args.path}" escapes write root`);
		if (!DIRS.has(r.slice(0, r.lastIndexOf("/")))) throw httpError(404, "Path does not exist");
		const n = files.get(r);
		const current = n?.kind === "file" ? sha(n.content) : null;
		if (args.expectedSha256 !== undefined && args.expectedSha256 !== current) return { outcome: "conflict", currentSha256: current };
		files.set(r, { kind: "file", content: args.content, mode: args.mode ?? 0o644 });
		return { outcome: "written", sha256: sha(args.content), sizeBytes: args.content.length };
	},
};

async function rpc<K extends keyof RpcContract>(method: K, input: unknown = null): Promise<Out<K>> {
	return rpcContract[method].output.parse(await h.behavior.callRpc(method, input)) as Out<K>;
}

const thread = (id: string, parentThreadId: string | null = null) =>
	makeThreadResponse({
		id,
		title: id === "thr_w1" ? "LIN-1: Receipts" : id,
		projectId: "proj_lin",
		parentThreadId,
		status: "idle",
		runtime: { displayStatus: "idle" },
	} as never);
const THREADS = new Map([
	["thr_main", thread("thr_main")],
	["thr_orch", thread("thr_orch", "thr_main")],
	["thr_w1", thread("thr_w1", "thr_orch")],
]);

const form = (id: string): FormInteraction => ({
	id,
	threadId: "thr_w1",
	status: "pending",
	statusReason: null,
	createdAt: Date.now(),
	expiresAt: Date.now() + 600_000,
	resolvedAt: null,
	origin: { kind: "plugin", pluginId: "secrets", rendererId: "secret-request" },
	payload: {
		kind: "plugin",
		data: {
			purpose: "Uploads",
			destination: { kind: "dotenv", path: PATH },
			fields: [{ name: "RECEIPTS_TOKEN", description: null }],
		},
	},
	resolution: null,
});

async function itemNow(id: string): Promise<Item | null> {
	for (const view of ["waiting", "answered"] as const) {
		const r = await rpc("inbox.list", { view });
		const e = r.entries.find((x) => x.is === "item" && x.item.id === id);
		if (e?.is === "item") return e.item;
	}
	return null;
}

beforeAll(async () => {
	const env = ob();
	const board = boardName("secret");
	client = new ObClient({ url: env.url, board });
	const host = createFakePluginHost({
		pluginId: "bb-tasks",
		agentSkillIds: ["bb-board"],
		settings: {
			url: env.url,
			board,
			userToken: env.tokens.user,
			botToken: env.tokens.bot,
			mainToken: env.tokens.main,
			orchToken: env.tokens.orch,
		},
		sdk: {
			projects: {
				list: async () => [{ id: "proj_lin", name: "Linden" }],
				get: async ({ projectId }: { projectId: string }) => ({ id: projectId, name: "Linden" }),
			},
			hosts: { get: async () => ({ id: "host_laptop", name: "laptop" }) },
			environments: { get: async () => ({ id: "env_w1", hostId: "host_laptop", path: WS }) },
			files: fakeFiles,
			threads: {
				get: async ({ threadId, include }: { threadId: string; include?: string }) => {
					const t = THREADS.get(threadId);
					if (!t) throw new Error(`no thread ${threadId}`);
					const withEnv = { ...t, environmentId: "env_w1" };
					return include === "host" ? { ...withEnv, host: { id: "host_laptop" } } : withEnv;
				},
				storageLocation: async () => ({ hostId: "host_laptop", storageRootPath: STORAGE }),
				list: async () => [...THREADS.values()],
				send: async ({ threadId, input }: { threadId: string; input: { type: string; text?: string }[] }) => {
					sends.push({ threadId, text: input.map((b) => b.text ?? "").join("\n") });
					return { ok: true, delivery: "sent" };
				},
				update: async ({ threadId }: { threadId: string }) => THREADS.get(threadId),
				stop: async () => ({ ok: true }),
				events: { list: async () => [] },
				interactions: {
					list: async ({ threadId }: { threadId: string }) =>
						interactions.filter((i) => i.threadId === threadId && i.status === "pending"),
					get: async ({ interactionId }: { interactionId: string }) => {
						const i = interactions.find((x) => x.id === interactionId);
						if (!i) throw Object.assign(new Error("not found"), { status: 404 });
						return i;
					},
					cancel: async () => {
						throw new Error("not expected");
					},
				},
			},
		} as never,
	});
	h = host.harness;
	await plugin(host.bb);
	await rpc("setup.provision");
	await until(async () => (await rpc("setup.status")).live === "live", "the live feed");
	await rpc("main.assign", { threadId: "thr_main" });
	await rpc("projects.update", { projectId: "proj_lin", orchestrator: "thr_orch" });
	await rpc("setup.switch", { watchers: true, notifier: true, agents: true });
}, 120_000);

afterAll(async () => {
	await h?.lifecycle.dispose();
});

describe("Fill in secrets", () => {
	it("asks the worker, follows bb's form through cancel and retry, and settles the same item on submit", async () => {
		const t = await fileTask(client, "lin", "Receipts", { [LABEL.link("thr_w1")]: "worker" });
		const filed = await client.createTask(who.orch("lin"), {
			channel: CHANNEL.inbox("lin"),
			text: encodeAskText(
				{
					kind: "secret",
					ask: "Add the receipts token",
					why: "Uploads need it.",
					steps: [
						{
							do: "Fill in the token in bb's secret form",
							where: "bb > LIN-1: Receipts",
							values: [{ label: "Name", value: "RECEIPTS_TOKEN" }],
							check: "The Inbox says bb wrote it",
						},
					],
					secret: { names: ["RECEIPTS_TOKEN"], writeEnv: ".env", purpose: "Uploads", thread: "thr_w1" },
				},
				null,
			),
			labels: { [LABEL.task]: t.id, [LABEL.source]: "thr_w1" },
			hold: { kind: "secret", reason: "Add the receipts token" },
		});
		const id = filed.task.id;
		await until(async () => (await itemNow(id))?.status.is === "waiting", "the item");

		// Click: the worker is asked to run the command in the background.
		const first = await rpc("inbox.requestSecret", { id });
		expect(first).toMatchObject({ opened: "thr_w1", form: { state: "asking", via: "thread" } });
		const ask = sends.filter((s) => s.threadId === "thr_w1");
		expect(ask).toHaveLength(1);
		expect(ask[0]!.text).toContain("bb secret request 'RECEIPTS_TOKEN' --write-env '.env' --purpose 'Uploads'");
		expect(ask[0]!.text).toContain("run_in_background");
		await until(async () => (await itemNow(id))?.secretForm?.state === "asking", "asking");
		expect((await itemNow(id))?.secretForm?.threadTitle).toBe("LIN-1: Receipts");

		// The worker opens it: bb says so.
		const f1 = form("pint_s1");
		interactions.push(f1);
		await h.emitThreadEvent("interaction.pending", { thread: THREADS.get("thr_w1")!, interaction: f1 } as never);
		const waiting = await until(async () => {
			const i = await itemNow(id);
			return i?.secretForm?.state === "waiting" ? i : null;
		}, "waiting");
		expect(waiting.secretForm).toMatchObject({ request: "pint_s1", path: PATH, expiresAt: f1.expiresAt });

		// The command dies: the form closes, the item stays.
		f1.status = "interrupted";
		f1.statusReason = "request-aborted";
		await h.emitThreadEvent("experimental_thread.events", { thread: THREADS.get("thr_w1")!, sequence: 9 } as never);
		const cancelled = await until(async () => {
			const i = await itemNow(id);
			return i?.secretForm?.state === "cancelled" ? i : null;
		}, "cancelled");
		expect(cancelled.status.is).toBe("waiting");
		expect(cancelled.secretForm?.reason).toBe("The command that opened it stopped");

		// Retry on the same item asks again; a new form opens and the user submits it.
		await rpc("inbox.requestSecret", { id });
		expect(sends.filter((s) => s.threadId === "thr_w1")).toHaveLength(2);
		const f2 = form("pint_s2");
		interactions.push(f2);
		await h.emitThreadEvent("interaction.pending", { thread: THREADS.get("thr_w1")!, interaction: f2 } as never);
		await until(async () => (await itemNow(id))?.secretForm?.request === "pint_s2", "the second form");
		f2.status = "resolved";
		f2.resolvedAt = Date.now();
		f2.resolution = { kind: "plugin_submitted", description: { detail: VALUE } } as FormInteraction["resolution"];
		await h.emitThreadEvent("thread.idle", { thread: THREADS.get("thr_w1")!, lastAssistantText: null } as never);

		// Submitted isn't written: bb writes the file after this, and the write can fail.
		const submitted = await until(async () => {
			const i = await itemNow(id);
			return i?.secretForm?.state === "submitted" ? i : null;
		}, "submitted");
		expect(submitted.status.is).toBe("waiting");
		expect(sends.filter((s) => s.threadId === "thr_w1")).toHaveLength(2);

		// The tail of the line the worker runs: only that thread may report, with the command's own output.
		const cli = (thread: string, exit: number, result: string) =>
			h.behavior.runCli(["secret-result", id, "--exit", String(exit), "--result", result], { threadId: thread });
		const success = JSON.stringify({ path: PATH, names: ["RECEIPTS_TOKEN"], added: 1, updated: 0, unchanged: 0 });
		const stranger = await cli("thr_orch", 0, success);
		expect(stranger.exitCode).not.toBe(0);
		// The asked thread's id alone proves nothing: no --json line, no write.
		const bare = await h.behavior.runCli(["secret-result", id, "--exit", "0"], { threadId: "thr_w1" });
		expect(bare.exitCode).not.toBe(0);
		expect((await itemNow(id))?.secretForm?.state).toBe("submitted");
		const ok = await cli("thr_w1", 0, success);
		expect(ok.exitCode).toBe(0);
		expect(ok.stdout).toContain("recorded that bb wrote the file");

		const written = await until(async () => {
			const i = await itemNow(id);
			return i?.secretForm?.state === "written" && i.status.is !== "waiting" ? i : null;
		}, "written and answered");
		expect(written.secretForm).toMatchObject({ names: ["RECEIPTS_TOKEN"], path: PATH, machine: "laptop" });
		expect(written.status.is === "with_agent" && written.status.answer?.action).toBe("secret_added");

		// The owner gets the answer to act on and close; the worker gets one line.
		const wake = await until(
			() => sends.find((s) => s.threadId === "thr_orch" && s.text.includes("Q: Add the receipts token")),
			"the answer to the orchestrator",
			30_000,
		);
		expect(wake.text).toContain(`RECEIPTS_TOKEN written to ${PATH} on laptop.`);
		const told = sends.filter((s) => s.threadId === "thr_w1");
		expect(told).toHaveLength(3);
		expect(told[2]!.text).toMatch(
			/^\[bb-tasks\] The user filled in RECEIPTS_TOKEN for item #\d+ \(LIN-1\): bb wrote them to .* on laptop\./,
		);

		// A late report changes nothing, and bb's multi-line --json envelope parses as one argument.
		const envelope = JSON.stringify({ ok: false, error: { code: "dotenv_write_conflict", message: "x" } }, null, 2);
		const late = await cli("thr_w1", 1, envelope);
		expect(late.exitCode).toBe(0);
		expect(late.stdout).toContain("done already");

		// On OB: status labels and the answer, nothing else.
		const root = await client.message(who.user(), id);
		const labels = Object.entries(root.labels).filter(([k]) => k.startsWith("secret."));
		expect(Object.fromEntries(labels)).toMatchObject({
			"secret.state": "written",
			"secret.via": "thread",
			"secret.thread": "thr_w1",
			"secret.request": "pint_s2",
			"secret.path": PATH,
			"secret.machine": "laptop",
			"secret.names": "RECEIPTS_TOKEN",
		});
		const replies = (await client.allReplies(who.user(), id)).replies;
		expect(JSON.stringify({ root, replies, sends })).not.toContain(VALUE);
	});
});

describe("Fill in secrets, in the Inbox card", () => {
	/** `overwrite`: the filer's secret.overwrite label, as create_task sets it. */
	async function fileSecret(names: string[], writeEnv: string, overwrite?: string) {
		const t = await fileTask(client, "lin", `Keys ${writeEnv}`, { [LABEL.link("thr_w1")]: "worker" });
		const filed = await client.createTask(who.orch("lin"), {
			channel: CHANNEL.inbox("lin"),
			text: encodeAskText(
				{
					kind: "secret",
					ask: "Add the receipts keys",
					why: "Uploads need them.",
					steps: [
						{
							do: "Fill in the keys in the Inbox",
							where: "bb > bb Tasks > Inbox",
							values: [{ label: "Names", value: names.join(", ") }],
							check: "The Inbox says bb Tasks wrote them",
						},
					],
					secret: { names, writeEnv, purpose: "Uploads", thread: "thr_w1" },
				},
				null,
			),
			labels: {
				[LABEL.task]: t.id,
				[LABEL.source]: "thr_w1",
				...(overwrite !== undefined ? { "secret.overwrite": overwrite } : {}),
			},
			hold: { kind: "secret", reason: "Add the receipts keys" },
		});
		const id = filed.task.id;
		await until(async () => (await itemNow(id))?.status.is === "waiting", "the item");
		return id;
	}
	const refusal = async (p: Promise<unknown>) => {
		try {
			await p;
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error("expected a refusal");
	};
	const open = async (id: string) => {
		const r = await rpc("inbox.openSecretInput", { id });
		if (r.via !== "inbox") throw new Error("expected the Inbox input");
		return r.session;
	};

	it("opens, refuses a wrong or reused nonce, writes mode 600 and answers with names only", async () => {
		files.set(`${WS}/.env.keys`, { kind: "file", content: "# kept\nOTHER=1\n", mode: 0o644 });
		const id = await fileSecret(["RECEIPTS_TOKEN", "RECEIPTS_SIGNING_SECRET"], ".env.keys");
		const session = await open(id);
		expect(session).toMatchObject({
			names: ["RECEIPTS_TOKEN", "RECEIPTS_SIGNING_SECRET"],
			path: `${WS}/.env.keys`,
			machine: "laptop",
			overwrite: false,
		});
		await until(async () => (await itemNow(id))?.secretForm?.state === "waiting", "waiting");
		const values = { RECEIPTS_TOKEN: DUMMY_A, RECEIPTS_SIGNING_SECRET: DUMMY_B };

		const closed = "This input has closed. Fill in secrets opens a new one.";
		expect(await refusal(rpc("inbox.saveSecretInput", { id, nonce: "x".repeat(43), values }))).toContain(closed);
		expect(fileCalls.some((c) => c.op === "write")).toBe(false);

		const saved = await rpc("inbox.saveSecretInput", { id, nonce: session.nonce, values });
		expect(saved.form).toMatchObject({ state: "written", via: "inbox", path: `${WS}/.env.keys`, machine: "laptop" });
		expect(await refusal(rpc("inbox.saveSecretInput", { id, nonce: session.nonce, values }))).toContain(closed);
		expect(fileCalls.filter((c) => c.op === "write")).toHaveLength(1);
		expect(files.get(`${WS}/.env.keys`)).toEqual({
			kind: "file",
			content: `# kept\nOTHER=1\nRECEIPTS_TOKEN='${DUMMY_A}'\nRECEIPTS_SIGNING_SECRET='${DUMMY_B}'\n`,
			mode: 0o600,
		});

		const written = await until(async () => {
			const i = await itemNow(id);
			return i?.status.is !== "waiting" && i?.secretForm?.state === "written" ? i : null;
		}, "written and answered");
		expect(written.status.is === "with_agent" && written.status.answer?.action).toBe("secret_added");
		const told = await until(
			() => sends.find((x) => x.threadId === "thr_w1" && x.text.includes("bb Tasks wrote them")),
			"the line to the worker",
		);
		expect(told.text).toContain(`RECEIPTS_TOKEN, RECEIPTS_SIGNING_SECRET for item #`);

		// OB, the plugin's log and every message: names and the path, never a value or the nonce.
		const root = await client.message(who.user(), id);
		expect(root.labels).toMatchObject({
			"secret.state": "written",
			"secret.via": "inbox",
			"secret.path": `${WS}/.env.keys`,
			"secret.machine": "laptop",
			"secret.names": "RECEIPTS_TOKEN,RECEIPTS_SIGNING_SECRET",
		});
		const replies = (await client.allReplies(who.user(), id)).replies;
		const seen = JSON.stringify({ root, replies, sends, logs: h.inspection.logEntries });
		for (const secret of [DUMMY_A, DUMMY_B, session.nonce]) expect(seen).not.toContain(secret);
	});

	it("refuses overwrite, symlinks, paths outside the folders and extra names, and keeps the item open", async () => {
		files.set(`${WS}/.env.taken`, { kind: "file", content: "RECEIPTS_TOKEN=old\n", mode: 0o600 });
		const taken = await fileSecret(["RECEIPTS_TOKEN"], ".env.taken");
		expect(await refusal(rpc("inbox.openSecretInput", { id: taken }))).toBe(
			`${WS}/.env.taken already sets RECEIPTS_TOKEN, and this item doesn't ask to replace it.`,
		);
		// Only `yes` allows it.
		const almost = await fileSecret(["RECEIPTS_TOKEN"], ".env.taken", "true");
		expect(await refusal(rpc("inbox.openSecretInput", { id: almost }))).toMatch(/doesn't ask to replace it/);

		files.set(`${WS}/.env.real`, { kind: "file", content: "", mode: 0o600 });
		files.set(`${WS}/.env.link`, { kind: "symlink", to: ".env.real" });
		const linked = await fileSecret(["RECEIPTS_TOKEN"], ".env.link");
		expect(await refusal(rpc("inbox.openSecretInput", { id: linked }))).toMatch(/is a symlink\. bb Tasks never writes through one/);

		const outside = await fileSecret(["RECEIPTS_TOKEN"], "/Users/cjk/.ssh/env");
		expect(await refusal(rpc("inbox.openSecretInput", { id: outside }))).toMatch(/outside the thread's workspace and storage folder/);

		const extra = await fileSecret(["RECEIPTS_TOKEN"], `${STORAGE}/extra.env`);
		const session = await open(extra);
		expect(
			await refusal(
				rpc("inbox.saveSecretInput", { id: extra, nonce: session.nonce, values: { RECEIPTS_TOKEN: DUMMY_A, PATH: DUMMY_B } }),
			),
		).toBe("The input sent names this item doesn't ask for. Nothing was written.");
		expect(files.has(`${STORAGE}/extra.env`)).toBe(false);

		for (const id of [taken, almost, linked, outside, extra]) expect((await itemNow(id))?.status.is).toBe("waiting");
		expect((await itemNow(extra))?.secretForm).toMatchObject({ state: "failed", via: "inbox" });
		// A refusal is the caller's answer, not a crash bb logs with the plugin.
		expect(JSON.stringify(h.inspection.logEntries)).not.toContain("already sets");
	});

	it("cancel keeps the item retryable and the label; with secret.overwrite=yes the line is replaced in place", async () => {
		files.set(`${WS}/.env.over`, { kind: "file", content: "A=1\nRECEIPTS_TOKEN=old # rotated\nB=2\n", mode: 0o644 });
		const id = await fileSecret(["RECEIPTS_TOKEN"], ".env.over", "yes");
		expect((await itemNow(id))?.secretOverwrite).toBe(true);
		const first = await open(id);
		expect(first).toMatchObject({ overwrite: true, replaces: ["RECEIPTS_TOKEN"] });
		const cancelled = await rpc("inbox.cancelSecretInput", { id, nonce: first.nonce });
		expect(cancelled.form).toMatchObject({ state: "cancelled", reason: "You closed the input" });
		expect((await client.message(who.user(), id)).labels["secret.overwrite"]).toBe("yes");
		const second = await open(id);
		await rpc("inbox.saveSecretInput", { id, nonce: second.nonce, values: { RECEIPTS_TOKEN: DUMMY_A } });
		expect(files.get(`${WS}/.env.over`)).toEqual({
			kind: "file",
			content: `A=1\nRECEIPTS_TOKEN='${DUMMY_A}' # rotated\nB=2\n`,
			mode: 0o600,
		});
		const root = await client.message(who.user(), id);
		expect(root.labels).toMatchObject({ "secret.state": "written", "secret.overwrite": "yes" });
	});
});
