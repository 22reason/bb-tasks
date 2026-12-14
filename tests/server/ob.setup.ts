// Starts a throwaway open-board with wrangler dev, mints the four principals of ADR 0001 with
// their `can` maps, and stops it after the run. Local only: a random admin secret, state in a
// temp dir that is removed. OB_DIR names the checkout (default ../open-board).

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ObEnv = {
	url: string;
	admin: string;
	tokens: { user: string; main: string; orch: string; bot: string };
	principals: { user: string; main: string; orch: string; bot: string };
};

declare module "vitest" {
	export interface ProvidedContext {
		ob: ObEnv;
	}
}

const freePort = () =>
	new Promise<number>((done, fail) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const port = (s.address() as { port: number }).port;
			s.close(() => done(port));
		});
		s.on("error", fail);
	});

export const CAN = {
	main: {
		"*": ["read"],
		"tasks/": "all",
		"inbox/": "all",
		"bb/orders": ["read", "post", "react"],
		"bb/projects": ["read", "post", "label"],
		"bb/config": ["read"],
	},
	// As on the live board: "all" includes manage, so an orchestrator runs tasks Main filed.
	orch: {
		"*": ["read"],
		"tasks/": "all",
		"inbox/": "all",
		"inbox/main": ["read"],
	},
	bot: { "*": ["read"], "tasks/": "all", "inbox/": "all", "bb/projects": ["read", "post", "label"] },
};

/** A running wrangler dev on a state dir. `stop` ends it and leaves the state for a restart. */
export type Running = { origin: string; stop: () => Promise<void> };

export function obRoot(): string {
	const root = resolve(process.env.OB_DIR ?? join(import.meta.dirname, "../../../open-board"));
	if (!existsSync(join(root, "node_modules", ".bin", "wrangler")))
		throw new Error(`No wrangler in ${root}: set OB_DIR to an open-board checkout with node_modules`);
	return root;
}

/**
 * OB's wrangler config without `build`, with absolute paths, written next to `state`. wrangler
 * dev runs build.command (vite into web/dist) on every start, and another wrangler watching
 * web/dist restarts its workerd, failing requests in flight. Needs a built web/dist.
 */
function noBuildConfig(root: string, state: string): string {
	const text = readFileSync(join(root, "wrangler.jsonc"), "utf8")
		.split("\n")
		.filter((l) => !/^\s*\/\//.test(l))
		.join("\n");
	const config = JSON.parse(text) as Record<string, unknown> & { assets?: { directory: string } };
	delete config.build;
	delete config.$schema;
	config.main = join(root, config.main as string);
	if (config.assets) config.assets.directory = join(root, config.assets.directory);
	const path = join(dirname(state), "wrangler.no-build.json");
	writeFileSync(path, JSON.stringify(config));
	return path;
}

/**
 * Starts wrangler dev on `state` with `secret` as ADMIN_SECRET and waits until OB answers at
 * `probe`. `build: false` skips OB's SPA build (see noBuildConfig).
 */
export async function startOb(
	state: string,
	secret: string,
	opts: { build?: boolean; probe?: string } = {},
): Promise<Running> {
	const root = obRoot();
	const built = existsSync(join(root, "web", "dist", "index.html"));
	const config = opts.build === false && built ? ["--config", noBuildConfig(root, state)] : [];
	const probe = opts.probe ?? "/api/board";
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	let log = "";
	const child: ChildProcess = spawn(
		join(root, "node_modules", ".bin", "wrangler"),
		[
			"dev",
			"--ip",
			"127.0.0.1",
			"--port",
			String(port),
			"--persist-to",
			state,
			"--var",
			`ADMIN_SECRET:${secret}`,
			"--show-interactive-dev-session=false",
			"--log-level",
			"warn",
			...config,
		],
		{ cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } },
	);
	const keep = (d: Buffer) => {
		log = (log + d.toString()).slice(-20_000);
	};
	child.stdout?.on("data", keep);
	child.stderr?.on("data", keep);
	const kill = () => {
		if (child.exitCode === null && child.pid) {
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch {}
		}
	};
	process.on("exit", kill);
	const stop = async () => {
		if (child.exitCode !== null) return;
		const exited = new Promise((done) => child.once("exit", done));
		kill();
		await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
		process.off("exit", kill);
	};
	const deadline = Date.now() + 120_000;
	for (;;) {
		if (child.exitCode !== null) throw new Error(`wrangler dev exited:\n${log.slice(-4000)}`);
		try {
			const res = await fetch(`${origin}${probe}`);
			if (res.ok) break;
		} catch {}
		if (Date.now() > deadline) {
			await stop();
			throw new Error(`no OB at ${origin} after 120 s:\n${log.slice(-4000)}`);
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	return { origin, stop };
}

/** Mints the four principals of ADR 0001 with their `can` maps. */
export async function mintPrincipals(origin: string, secret: string): Promise<ObEnv> {
	const mint = async (body: Record<string, unknown>) => {
		const res = await fetch(`${origin}/api/admin/people`, {
			method: "POST",
			headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		if (res.status !== 201) throw new Error(`minting ${String(body.handle)}: ${res.status} ${await res.text()}`);
		return (await res.json()) as { token: string };
	};
	const user = await mint({ handle: "ada", name: "Ada", kind: "person", admin: true });
	const main = await mint({ handle: "bb-main", kind: "deployment", can: CAN.main });
	const orch = await mint({ handle: "bb-orch", kind: "deployment", can: CAN.orch });
	const bot = await mint({ handle: "bb-tasks", kind: "deployment", can: CAN.bot });
	return {
		url: origin,
		admin: secret,
		tokens: { user: user.token, main: main.token, orch: orch.token, bot: bot.token },
		principals: { user: "ob:user:ada", main: "ob:bot:bb-main", orch: "ob:bot:bb-orch", bot: "ob:bot:bb-tasks" },
	};
}

/** vitest's TestProject, as far as this file uses it (vitest/node types pull in untyped deps). */
type Provider = { provide(key: "ob", value: ObEnv): void };

export default async function setup(project: Provider) {
	const dir = mkdtempSync(join(tmpdir(), "bb-tasks-ob-"));
	const secret = randomBytes(24).toString("hex");
	let ob: Running;
	try {
		ob = await startOb(join(dir, "state"), secret, { build: false });
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	try {
		project.provide("ob", await mintPrincipals(ob.origin, secret));
	} catch (error) {
		await ob.stop();
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return async () => {
		await ob.stop();
		rmSync(dir, { recursive: true, force: true });
	};
}
