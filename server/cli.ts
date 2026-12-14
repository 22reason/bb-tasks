// bb board-tasks migrate --db <path> --board <name> [--dry-run]
// bb board-tasks reconcile --db <path> --board <name>
// bb board-tasks cursor --board <name>
// bb board-tasks since --board <name> --cursor <OB event cursor> [--json]
// bb board-tasks secret-result <item> --exit <code> [--result <bb secret request --json output>]
//
// Agents use vb and OB's MCP server, not this CLI. migrate, reconcile, cursor and since are the
// user's, for the one-time move from the old plugin's database: the cutover records the cursor,
// and a rollback lists what OB received since then (read only). secret-result is hidden: it is the
// tail of the line Fill in secrets sends a thread (server/secret-form.ts), and tells bb Tasks
// whether bb wrote the file. bb takes the calling thread from BB_THREAD_ID, so a success counts
// only for a form bb shows as submitted, with the command's own --json line (server/secret-form.ts).

import { type BbPluginApi, cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import { isAbsolute } from "node:path";
import type { MigrationReport } from "../shared/contract";
import { UserError } from "./board/board";
import type { Runtime } from "./runtime";
import { sinceText } from "./since";

const options = {
	db: { type: "string", required: true, description: "Absolute path of a copy of the old plugin's database" },
	board: { type: "string", required: true, description: "The OB board to write to or check" },
	json: { type: "boolean", description: "Print JSON" },
} as const;

function text(r: MigrationReport, verb: string) {
	const lines = [
		`${verb} ${r.board}${r.dryRun ? " (dry run)" : ""}: ${r.written} written, ${r.skipped} already there, ${r.failed.length} failed, ${r.differences.length} differences.`,
		...r.failed.slice(0, 20).map((f) => `failed ${f.oldId}: ${f.error}`),
		...r.differences.slice(0, 50).map((d) => `differs: ${d}`),
		`Report: ${r.reportPath}`,
	];
	return lines.join("\n");
}

/** A UserError becomes the CLI's error; anything else is a bug and stays one. */
async function userErrors<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof UserError) throw new PluginCliError(error.message, { code: "board_tasks" });
		throw error;
	}
}

async function run(fn: () => Promise<MigrationReport>, verb: string, json: boolean | undefined) {
	try {
		const r = await fn();
		const ok = r.failed.length === 0 && r.differences.length === 0;
		return { exitCode: ok ? 0 : 1, stdout: json ? JSON.stringify(r) : text(r, verb) };
	} catch (error) {
		if (error instanceof UserError) throw new PluginCliError(error.message, { code: "board_tasks" });
		throw error;
	}
}

function dbPath(db: string) {
	if (!isAbsolute(db)) throw new PluginCliError("--db must be an absolute path", { code: "db_path" });
	return db;
}

export function registerCli(bb: BbPluginApi, rt: Runtime) {
	bb.cli.register(
		defineCli({
			name: "board-tasks",
			summary: "Move bb Tasks from the old plugin's database to open-board, and list what to move back on a rollback",
			commands: {
				migrate: cliCommand({
					summary: "Write the old database's records to an OB board. --dry-run writes them to <board>-dryrun instead.",
					options: {
						...options,
						"dry-run": { type: "boolean", description: "Write to the scratch board <board>-dryrun" },
					},
					async run(input) {
						const dryRun = !!input.options["dry-run"];
						const board = dryRun ? `${input.options.board}-dryrun` : input.options.board;
						return run(
							() => rt.migrate({ db: dbPath(input.options.db), board, dryRun }),
							"Migrated to",
							input.options.json,
						);
					},
				}),
				reconcile: cliCommand({
					summary: "Compare the old database with an OB board, count by count and field by field",
					options,
					async run(input) {
						return run(
							() =>
								rt.migrate({
									db: dbPath(input.options.db),
									board: input.options.board,
									dryRun: false,
									reconcileOnly: true,
								}),
							"Reconciled",
							input.options.json,
						);
					},
				}),
				cursor: cliCommand({
					summary: "Print the board's head cursor now, for the cutover to record",
					options: { board: options.board, json: options.json },
					async run(input) {
						const r = await userErrors(() => rt.cursor({ board: input.options.board }));
						return { exitCode: 0, stdout: input.options.json ? JSON.stringify(r) : r.cursor };
					},
				}),
				"secret-result": cliCommand({
					summary: "For Fill in secrets: tell bb Tasks how bb secret request ended. The line bb Tasks sends runs it.",
					hidden: true,
					positionals: [{ name: "item", required: true, description: "The secret item's id" }] as const,
					options: {
						exit: { type: "integer", min: 0, max: 255, required: true, description: "bb secret request's exit code" },
						result: {
							type: "string",
							description: "What bb secret request --json printed: names and a path, or an error",
						},
					},
					async run(input, ctx) {
						const line = await userErrors(() =>
							rt.bbside.forms.confirm({
								itemId: input.positionals.item,
								thread: ctx.threadId,
								exit: input.options.exit,
								output: input.options.result,
							}),
						);
						return { exitCode: 0, stdout: `${line}\n` };
					},
				}),
				since: cliCommand({
					summary:
						"List what OB received after a cursor that the old plugin would need filed again: items, work tasks, outcomes, standing orders, the registry. Read only.",
					options: {
						board: options.board,
						cursor: { type: "string", required: true, description: "The cursor `cursor` printed at the cutover" },
						json: options.json,
					},
					async run(input) {
						const r = await userErrors(() => rt.since({ board: input.options.board, cursor: input.options.cursor }));
						return { exitCode: 0, stdout: input.options.json ? JSON.stringify(r) : sinceText(r) };
					},
				}),
			},
		}),
	);
}
