#!/usr/bin/env node
// Live check of the Inbox blocker flow on the real board. Run it from a thread that has the
// board env (Main or an orchestrator: BOARD_URL, BOARD_TOKEN, BOARD_PROFILE), on a bb with
// this plugin installed from main:
//
//   node scripts/live/blocker-check.mjs [--channel inbox/per] [--owner <thread>] [--plugin board-tasks]
//
// 1. Files a "[test] ... ignore" action item in --channel that needs the output back, owned by
//    --owner (default: this thread, $BB_THREAD_ID).
// 2. Tries to finish it without the output: Done and Looks good through inbox.answer, and a
//    hand-written answer block through board.reply. Each must be refused, the item still held.
// 3. Answers it with the output through inbox.answer.
// 4. Waits for the notifier's receipt: the answer reached --owner. That thread gets one
//    "[bb-tasks] ... item #N" message from this; it needs no action.
// 5. Closes the item (claim, complete). On a failure it cancels the item instead.
//
// Exit 0 when every check passed. --bb names the bb binary (default: bb on PATH).

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({
	options: {
		channel: { type: "string", default: "inbox/per" },
		owner: { type: "string", default: process.env.BB_THREAD_ID ?? "" },
		plugin: { type: "string", default: "board-tasks" },
		bb: { type: "string", default: "bb" },
		timeout: { type: "string", default: "120" },
	},
});

const die = (message) => {
	process.stderr.write(`${message}\n`);
	process.exit(2);
};
const need = (name) => process.env[name] || die(`${name} is not set: run this from Main or an orchestrator.`);
const board = need("BOARD_URL").replace(/\/+$/, "");
const token = need("BOARD_TOKEN");
const profile = process.env.BOARD_PROFILE;
if (!opt.owner) die("No owner thread: pass --owner thr_... or run inside a bb thread.");
if (!opt.channel.startsWith("inbox/")) die("--channel must be inbox/<slug>.");
const deadline = Date.now() + Number(opt.timeout) * 1000;

const run = randomBytes(4).toString("hex");
const marker = `blocker-check-${run}`;
const tmp = mkdtempSync(join(tmpdir(), "bbt-blocker-"));
const results = [];
const check = (name, ok, detail = "") => {
	results.push({ name, ok });
	process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}\n`);
	return ok;
};

async function ob(method, path, body) {
	const res = await fetch(`${board}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			...(profile ? { "x-board-profile": profile } : {}),
			accept: "application/json",
			...(body ? { "content-type": "application/json" } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	const json = await res.json().catch(() => null);
	if (!res.ok) {
		const e = json?.error;
		throw new Error(
			`${method} ${path}: ${res.status} ${typeof e === "object" ? `${e.code}: ${e.message}` : (e ?? "")}`,
		);
	}
	return json;
}

/** bb plugin rpc call: { ok: true, value } or { ok: false, error }. */
let calls = 0;
function rpc(method, input) {
	const file = join(tmp, `in-${++calls}.json`);
	writeFileSync(file, JSON.stringify(input));
	return new Promise((done) => {
		execFile(
			opt.bb,
			["plugin", "rpc", "call", opt.plugin, method, "--input-file", file, "--json"],
			{ timeout: 60_000 },
			(error, stdout, stderr) => {
				let parsed = null;
				try {
					parsed = JSON.parse(stdout);
				} catch {}
				if (!error) return done({ ok: true, value: parsed });
				const message = parsed?.error?.message ?? (stderr || error.message);
				done({ ok: false, error: String(message).trim() });
			},
		);
	});
}

async function until(what, fn) {
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 1000));
	}
}

const stateOf = async (id) => (await ob("GET", `/messages/${id}?limit=1`)).message.task?.state ?? null;

const ask = {
	kind: "action",
	ask: "[test] Blocker check, ignore",
	why: "A script checks that the Inbox holds an item until its output comes back. It answers and closes this item itself.",
	steps: [
		{
			do: "Print the check word",
			where: "/tmp",
			command: `echo ${marker}`,
			check: `It prints ${marker}`,
		},
	],
	needsOutput: true,
};

let itemId = null;
let closed = false;
try {
	// 1. File it.
	const filed = await ob("POST", "/tasks", {
		channel: opt.channel,
		id: `test-${marker}`,
		text: `\`\`\`json#bb.ask@1\n${JSON.stringify(ask)}\n\`\`\`\nDetails: filed by scripts/live/blocker-check.mjs, run ${run}.`,
		hold: { kind: "action", reason: ask.ask },
		labels: { source: opt.owner, wake: opt.owner, test: "blocker-check" },
	});
	itemId = filed.task.id;
	check("filed the test item", filed.task.task?.state === "blocked", `#${itemId} in ${opt.channel}`);

	const listed = await until("the item in the plugin's Inbox", async () => {
		const r = await rpc("inbox.list", { view: "waiting" });
		if (!r.ok) throw new Error(`inbox.list: ${r.error}`);
		return r.value.entries.find((e) => e.is === "item" && e.item.id === itemId)?.item ?? null;
	});
	check("the plugin shows it needing output", listed.ask.needsOutput === true);
	check("the card names the owner thread", listed.target === opt.owner, `target ${listed.target}`);

	// 2. Without the output.
	for (const action of ["done", "looks_good"]) {
		const r = await rpc("inbox.answer", { id: itemId, action, clientId: `${marker}-${action}` });
		check(
			`inbox.answer ${action} without output is refused`,
			!r.ok && /Paste the output/.test(r.error),
			r.ok ? "it went through" : r.error,
		);
	}
	const forged = await rpc("board.reply", {
		re: itemId,
		text: 'Done.\n\n```json#bb.answer@1\n{"action":"done"}\n```',
		clientId: `${marker}-forged`,
	});
	check(
		"board.reply with an answer block is refused",
		!forged.ok && /bb\.answer/.test(forged.error),
		forged.ok ? "it went through" : forged.error,
	);
	check("the item is still held", (await stateOf(itemId)) === "blocked");

	// 3. With it.
	const answer = await rpc("inbox.answer", {
		id: itemId,
		action: "done",
		text: marker,
		clientId: `${marker}-answer`,
	});
	check("inbox.answer done with the output goes through", answer.ok, answer.ok ? "" : answer.error);

	// 4. The owner got it.
	if (answer.ok) {
		const delivery = await until("the delivery receipt", async () => {
			const r = await rpc("inbox.list", { view: "answered" });
			const item = r.ok ? r.value.entries.find((e) => e.is === "item" && e.item.id === itemId)?.item : null;
			const d = item?.status?.is === "with_agent" ? item.status.delivery : null;
			return d && d.status !== "sending" ? d : null;
		});
		check(
			"the answer reached the owner thread",
			["started", "queued", "steered", "dispatched"].includes(delivery.status) && delivery.thread === opt.owner,
			`${delivery.status} to ${delivery.thread}${delivery.error ? `: ${delivery.error}` : ""}`,
		);
	}

	// 5. Close it.
	const claim = await ob("POST", `/tasks/${itemId}/claim`, {});
	await ob("POST", `/tasks/${itemId}/complete`, {
		epoch: claim.claim.epoch,
		token: claim.claim.token,
		result: "[test] Closed by the blocker check",
	});
	closed = true;
	check("closed the test item", (await stateOf(itemId)) === "completed");
} catch (error) {
	check("ran to the end", false, error instanceof Error ? error.message : String(error));
} finally {
	if (itemId && !closed) {
		try {
			await ob("POST", `/tasks/${itemId}/cancel`, { reason: "[test] The blocker check stopped early" });
			process.stdout.write(`Cancelled #${itemId}.\n`);
		} catch (error) {
			process.stdout.write(`Couldn't cancel #${itemId}: ${error.message}. Dismiss it in the Inbox.\n`);
		}
	}
	rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
process.stdout.write(`${failed ? `${failed} check(s) failed` : "All checks passed"} (run ${run}).\n`);
process.exit(failed ? 1 : 0);
