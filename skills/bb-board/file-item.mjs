#!/usr/bin/env node
// Files an Inbox item from the shell: a task created held in inbox/<slug> whose text is a
// bb.ask@1 block, then the details. vb 0.53.0 can't create a held task, so this sends
// POST /tasks itself with the env vb reads (BOARD_URL, BOARD_TOKEN, BOARD_PROFILE). The ask
// comes from a JSON file, so the steps never pass through shell quoting or JSON inside JSON.
//
//   node file-item.mjs --channel inbox/lin --id lin-spf-check --ask ask.json \
//     [--details details.md] [--task <work task id>] [--source <thread>] [--label k=v]... [--json]
//
// --ask - reads the ask from stdin. Prints the item's id and number, or OB's refusal (the field
// path and how to fix it) and exits 1. Sending the same --id again files it once.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const usage =
	"usage: node file-item.mjs --channel inbox/<slug> --id <short id> --ask <ask.json|-> [--details <file>] [--task <id>] [--source <thread>] [--label k=v]... [--json]";

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

let args;
try {
	args = parseArgs({
		options: {
			channel: { type: "string" },
			id: { type: "string" },
			ask: { type: "string" },
			details: { type: "string" },
			task: { type: "string" },
			source: { type: "string" },
			label: { type: "string", multiple: true },
			json: { type: "boolean" },
		},
	}).values;
} catch (error) {
	fail(`${error.message}\n${usage}`);
}
if (!args.channel || !args.id || !args.ask) fail(usage);
if (!args.channel.startsWith("inbox/")) fail("--channel must be inbox/<slug>: items live there.");

const env = (name) => process.env[name] || fail(`${name} is not set. bb Tasks sets it for Main and orchestrators.`);
const url = env("BOARD_URL").replace(/\/+$/, "");
const token = env("BOARD_TOKEN");
const profile = process.env.BOARD_PROFILE;

const read = (path) => (path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8"));
let ask;
try {
	ask = JSON.parse(read(args.ask));
} catch (error) {
	fail(`--ask: not JSON: ${error.message}`);
}
if (!ask || typeof ask !== "object" || typeof ask.kind !== "string" || typeof ask.ask !== "string")
	fail("--ask: a bb.ask@1 object with at least kind, ask and why.");

const labels = {};
for (const pair of args.label ?? []) {
	const at = pair.indexOf("=");
	if (at < 1) fail(`--label ${pair}: use key=value`);
	labels[pair.slice(0, at)] = pair.slice(at + 1);
}
if (args.task) labels.task = args.task;
if (args.source) labels.source = args.source;

const details = args.details ? read(args.details).trim() : "";
const text = `\`\`\`json#bb.ask@1\n${JSON.stringify(ask)}\n\`\`\`${details ? `\n${details}` : ""}`;
const body = {
	channel: args.channel,
	id: args.id,
	text,
	hold: { kind: ask.kind, reason: ask.ask },
	...(Object.keys(labels).length ? { labels } : {}),
};

const res = await fetch(`${url}/tasks`, {
	method: "POST",
	headers: {
		authorization: `Bearer ${token}`,
		...(profile ? { "x-board-profile": profile } : {}),
		"content-type": "application/json",
		accept: "application/json",
	},
	body: JSON.stringify(body),
});
const answer = await res.json().catch(() => null);
if (!res.ok) {
	const raw = answer?.error;
	const e = raw && typeof raw === "object" ? raw : { code: raw, message: answer?.message };
	const where = e.path ?? answer?.path;
	const hint = e.hint ?? answer?.hint;
	fail(
		[
			`OB refused it (${res.status} ${e.code ?? "error"}): ${e.message ?? JSON.stringify(answer)}`,
			...(where ? [`at ${where}`] : []),
			...(hint && !String(e.message).includes(hint) ? [`fix: ${hint}`] : []),
		].join("\n"),
	);
}
const task = answer.task;
if (args.json) process.stdout.write(`${JSON.stringify(task)}\n`);
else
	process.stdout.write(
		`Filed item ${task.id}${task.labels?.["board.number"] ? ` (#${task.labels["board.number"]})` : ""} in ${task.channel}, ${task.task?.state ?? "held"}.\n`,
	);
