// Agents use OB directly: the MCP calls in skills/bb-board/SKILL.md, sent as an orchestrator
// to OB's /mcp endpoint with the inbox rules on, and `vb` with the env the plugin hands out.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { agentConfig } from "../../server/agents";
import { BbSide, ThreadCache } from "../../server/bbside";
import type { Board } from "../../server/board/board";
import type { ObClient } from "../../server/board/client";
import { CHANNEL, numberOf, type WireMessage, type WireSummary } from "../../server/board/vocab";
import { freshBoard, ob, openBoard, project, until, who } from "./helpers";

const run = promisify(execFile);
const SKILL = readFileSync(join(import.meta.dirname, "../../skills/bb-board/SKILL.md"), "utf8");
const FILE_ITEM = join(import.meta.dirname, "../../skills/bb-board/file-item.mjs");
type JsonSchema = { properties?: Record<string, JsonSchema>; required?: string[] };
const VB = join(
	resolve(process.env.OB_DIR ?? join(import.meta.dirname, "../../../open-board")),
	"node_modules",
	".bin",
	"vb",
);

/** Every `<tool> {json}` line in the skill's code blocks. */
function skillCalls(tool: string): Record<string, unknown>[] {
	return SKILL.split("\n")
		.filter((l) => l.startsWith(`${tool} {`))
		.map((l) => JSON.parse(l.slice(tool.length + 1)) as Record<string, unknown>);
}
const stepExample = () => {
	const block = SKILL.split("```json\n")[1]!.split("\n```")[0]!;
	return JSON.parse(block) as { kind: string; ask: string };
};

type Tool = { ok: true; value: Record<string, unknown> } | { ok: false; text: string };

async function rpcMcp(client: ObClient, profile: string, body: Record<string, unknown>, token = ob().tokens.orch) {
	const res = await fetch(client.mcpUrl, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"x-board-profile": profile,
			"content-type": "application/json",
			accept: "application/json",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
	});
	return res;
}

/** A tool call as the orchestrator of `profile`, or as Main with profile "main" and Main's token. */
async function mcp(
	client: ObClient,
	profile: string,
	name: string,
	args: Record<string, unknown>,
	token = profile === "main" ? ob().tokens.main : ob().tokens.orch,
): Promise<Tool> {
	const res = await rpcMcp(client, profile, { method: "tools/call", params: { name, arguments: args } }, token);
	const body = (await res.json()) as {
		result?: { isError?: boolean; content: { text: string }[] };
		error?: { message: string };
	};
	if (body.error) throw new Error(body.error.message);
	const text = body.result!.content.map((c) => c.text).join("\n");
	return body.result!.isError ? { ok: false, text } : { ok: true, value: JSON.parse(text) as Record<string, unknown> };
}
const must = (t: Tool) => {
	if (!t.ok) throw new Error(t.text);
	return t.value;
};

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});

describe("agents on OB, as the skill says", () => {
	it("files a task and an item over MCP with the rules on, and the plugin shows them", async () => {
		const client = await freshBoard({ rules: true });
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");

		const [taskCall] = skillCalls("create_task").filter((c) => c.channel === "tasks/lin");
		const task = must(await mcp(client, "lin", "create_task", taskCall!)).task as WireMessage;
		expect(numberOf(task)).toBe(1);

		const [itemCall] = skillCalls("create_task").filter((c) => c.channel === "inbox/lin");
		const filled = { ...itemCall!, labels: { task: task.id, source: "thr_w1" } };
		const item = must(await mcp(client, "lin", "create_task", filled)).task as WireMessage;
		expect(item.task?.state).toBe("blocked");

		// The step example in the skill passes the schema.
		const step = stepExample();
		const action = await mcp(client, "lin", "create_task", {
			channel: "inbox/lin",
			id: "lin-receipts-token",
			hold: { kind: step.kind, reason: step.ask },
			text: `\`\`\`json#bb.ask@1\n${JSON.stringify(step)}\n\`\`\``,
		});
		expect(action.ok, action.ok ? "" : action.text).toBe(true);

		// A vague step comes back as a tool error naming the field.
		const vague = {
			...step,
			steps: [
				{
					do: "See the details file",
					where: "https://lumen.example.com/settings",
					values: [{ label: "Name", value: "X" }],
					check: "It works",
				},
			],
		};
		const bad = await mcp(client, "lin", "create_task", {
			channel: "inbox/lin",
			hold: { kind: "action", reason: step.ask },
			text: `\`\`\`json#bb.ask@1\n${JSON.stringify(vague)}\n\`\`\``,
		});
		expect(bad.ok).toBe(false);
		expect(!bad.ok && bad.text).toMatch(/invalid_block/);
		expect(!bad.ok && bad.text).toMatch(/steps\[0\]\.do/);

		const [needsCall] = skillCalls("set_task_needs");
		must(await mcp(client, "lin", "set_task_needs", { ...needsCall!, id: task.id, needs: [item.id] }));

		const shown = await until(() => board.p.item(item.id, Date.now()), "the item in the projection");
		expect(shown.task?.key).toBe("LIN-1");
		expect(shown.source).toBe("thr_w1");
		await until(
			() => board.p.task(task.id, Date.now())?.status.is === "waiting_on_you",
			"the task waiting on the user",
		);
	});

	it("works with vb and the env the plugin hands out", async () => {
		const client = await freshBoard();
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const env = { ...process.env, BOARD_URL: client.boardUrl, BOARD_TOKEN: ob().tokens.orch, BOARD_PROFILE: "lin" };
		const vb = (...args: string[]) => run(VB, args, { env, timeout: 30_000 });

		const created = await vb(
			"tasks",
			"create",
			CHANNEL.tasks("lin"),
			"Upload flow\n\nUploads go to R2.",
			"--idempotency-key",
			"lin-upload-flow",
			"--json",
		);
		const again = await vb(
			"tasks",
			"create",
			CHANNEL.tasks("lin"),
			"Upload flow\n\nUploads go to R2.",
			"--idempotency-key",
			"lin-upload-flow",
			"--json",
		);
		const id = (JSON.parse(created.stdout) as { task: WireMessage }).task.id;
		expect((JSON.parse(again.stdout) as { task: WireMessage }).task.id).toBe(id);
		await until(() => board.p.task(id, Date.now())?.key === "LIN-1", "LIN-1 from vb");

		await vb("tasks", "claim", id, "--json");
		await vb("tasks", "complete", id, "Shipped in PR #42");
		await until(() => board.p.task(id, Date.now())?.status.is === "done", "LIN-1 done");
		const listed = await vb("tasks", CHANNEL.tasks("lin"), "--state", "all", "--json");
		expect(listed.stdout).toContain(id);
	});
});

describe("structured steps from today's clients", () => {
	it("the skill's create_task calls fit the create tool OB serves, and steps ride in the block", async () => {
		const client = await freshBoard({ rules: true });
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");

		const listed = (await (await rpcMcp(client, "lin", { method: "tools/list", params: {} })).json()) as {
			result: { tools: { name: string; inputSchema: JsonSchema }[] };
		};
		const create = listed.result.tools.find((t) => t.name === "create_task")!.inputSchema;
		const props = create.properties!;
		const calls = skillCalls("create_task");
		expect(calls.length).toBeGreaterThanOrEqual(2);
		for (const call of calls) {
			for (const key of Object.keys(call)) expect(props, `create_task takes ${key}`).toHaveProperty(key);
			for (const key of create.required ?? []) expect(call).toHaveProperty(key);
			if (call.hold)
				for (const key of props.hold!.required ?? []) expect(call.hold as object, `hold.${key}`).toHaveProperty(key);
		}
		// Steps are no tool argument: they go in the bb.ask@1 block in text.
		expect(props).not.toHaveProperty("steps");

		const step = stepExample();
		const task = must(await mcp(client, "lin", "create_task", skillCalls("create_task")[0]!)).task as WireMessage;
		const filed = must(
			await mcp(client, "lin", "create_task", {
				channel: "inbox/lin",
				id: "lin-receipts-check",
				hold: { kind: step.kind, reason: step.ask },
				labels: { task: task.id, source: "thr_w1" },
				text: `\`\`\`json#bb.ask@1\n${JSON.stringify(step)}\n\`\`\`\nDetails: the token is in 1Password under Lumen R2.`,
			}),
		).task as WireMessage;
		const shown = await until(() => board.p.item(filed.id, Date.now()), "the item");
		expect(shown.ask.kind).toBe("action");
		expect(shown.ask.steps.map((s) => s.command)).toEqual([null, "npm run check:uploads"]);
		expect(shown.ask.needsOutput).toBe(true);
	});

	it("files an item from the shell with file-item.mjs, then vb does the rest", async () => {
		const client = await freshBoard({ rules: true });
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		const env = { ...process.env, BOARD_URL: client.boardUrl, BOARD_TOKEN: ob().tokens.orch, BOARD_PROFILE: "lin" };
		const vb = (...args: string[]) => run(VB, args, { env, timeout: 30_000 });
		const fileItem = (...args: string[]) => run(process.execPath, [FILE_ITEM, ...args], { env, timeout: 30_000 });
		const dir = mkdtempSync(join(tmpdir(), "bbt-item-"));
		try {
			const ask = join(dir, "ask.json");
			const details = join(dir, "details.md");
			writeFileSync(ask, JSON.stringify(stepExample()));
			writeFileSync(details, "Details: the token is in 1Password under Lumen R2, item 4f2a.");

			const task = (
				JSON.parse(
					(await vb("tasks", "create", CHANNEL.tasks("lin"), "Receipt uploads\n\nUploads reach R2.", "--json")).stdout,
				) as { task: WireMessage }
			).task;
			// vb alone can't make the held task the inbox rule asks for.
			await expect(vb("tasks", "create", CHANNEL.inbox("lin"), "Add the receipts token")).rejects.toMatchObject({
				stderr: expect.stringMatching(/hold/),
			});

			const args = ["--channel", "inbox/lin", "--id", "lin-receipts-token", "--ask", ask, "--details", details];
			const links = ["--task", task.id, "--source", "thr_w1", "--json"];
			const item = JSON.parse((await fileItem(...args, ...links)).stdout) as WireMessage;
			expect(item.task?.state).toBe("blocked");
			const again = JSON.parse((await fileItem(...args, ...links)).stdout) as WireMessage;
			expect(again.id).toBe(item.id);

			await vb("tasks", "needs", task.id, item.id);
			const shown = await until(() => board.p.item(item.id, Date.now()), "the item");
			expect(shown.ask.steps).toHaveLength(2);
			expect(shown.ask.needsOutput).toBe(true);
			expect(shown.ask.details).toContain("item 4f2a");
			expect(shown.source).toBe("thr_w1");
			expect(shown.task?.key).toBe("LIN-1");
			await until(
				() => board.p.task(task.id, Date.now())?.status.is === "waiting_on_you",
				"the task waiting on the user",
			);

			// A vague step comes back with the field path, and nothing is filed.
			const vague = { ...stepExample(), steps: [{ do: "See the details file", where: "/tmp", check: "It works" }] };
			writeFileSync(ask, JSON.stringify(vague));
			const bad = await fileItem("--channel", "inbox/lin", "--id", "lin-vague", "--ask", ask).then(
				() => null,
				(error: { code: number; stderr: string }) => error,
			);
			expect(bad?.code).toBe(1);
			expect(bad?.stderr).toMatch(/invalid_block/);
			expect(bad?.stderr).toMatch(/steps\[0\]\.do/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("a key that already has a task", () => {
	it("the orchestrator takes Main's task by its key, and the worker, outcomes and result land on it", async () => {
		const client = await freshBoard({ rules: true });
		const board = await openBoard(client);
		open.push(board);
		await project(board, "proj_lin", "Linden");
		await board.setConfig({ main: "thr_main" });
		const env = { ...process.env, BOARD_URL: client.boardUrl, BOARD_TOKEN: ob().tokens.orch, BOARD_PROFILE: "lin" };
		const vb = (...args: string[]) => run(VB, args, { env, timeout: 30_000 });

		// Main files the task and hands the key on. Its own retry makes it once.
		const [taskCall] = skillCalls("create_task").filter((c) => c.channel === "tasks/lin");
		const filed = must(await mcp(client, "main", "create_task", { ...taskCall!, id: "main-receipt-view" }))
			.task as WireMessage;
		const key = `LIN-${numberOf(filed)}`;
		expect(key).toBe("LIN-1");
		const retry = must(await mcp(client, "main", "create_task", { ...taskCall!, id: "main-receipt-view" }))
			.task as WireMessage;
		expect(retry.id).toBe(filed.id);

		// The orchestrator gets "LIN-1: Receipt view" and looks the key up the way the skill says.
		const lookup = (k: string) => {
			const [call] = skillCalls("list_tasks").filter((c) => Array.isArray(c.label));
			return { ...call!, channel: "tasks/lin", label: [`board.number=${k.split("-")[1]}`] };
		};
		const byMcp = must(await mcp(client, "lin", "list_tasks", lookup(key))).tasks as WireSummary[];
		expect(byMcp.map((t) => t.message.id)).toEqual([filed.id]);
		const byVb = JSON.parse(
			(await vb("tasks", "tasks/lin", "--state", "all", "--label", "board.number=1", "--json")).stdout,
		) as { tasks: WireSummary[] };
		expect(byVb.tasks.map((t) => t.message.id)).toEqual([filed.id]);
		// A key with no task finds nothing, and the skill says to ask rather than file.
		expect(must(await mcp(client, "lin", "list_tasks", lookup("LIN-9"))).tasks).toEqual([]);

		// The worker it spawns under the key links to that task.
		const side = new BbSide({} as never, board, new ThreadCache(), null);
		const worker = { id: "thr_w1", title: `${key}: Receipt view`, parentThreadId: "thr_orch" };
		expect(await side.inferLink(worker as never)).toBe(filed.id);
		await until(
			() => board.p.task(filed.id, Date.now())?.threads.some((t) => t.thread === "thr_w1" && t.as === "worker"),
			"the worker linked",
		);
		// It reports to the orchestrator, which records the outcome on the same task.
		const report = agentConfig(board.p, true, { id: "thr_w1", parentThreadId: "thr_orch", sourceThreadId: null });
		expect(report.instructions).toContain('bb thread tell "thr_orch"');
		must(
			await mcp(client, "lin", "reply", {
				re: filed.id,
				text: "Opened PR #42 with the receipt view",
				labels: { outcome: "pr", thread: "thr_w1" },
			}),
		);

		// The orchestrator runs Main's task like its own: it files an item, sets the task's needs,
		// and holds it for review without asking Main.
		const [itemCall] = skillCalls("create_task").filter((c) => c.channel === "inbox/lin");
		const item = must(
			await mcp(client, "lin", "create_task", { ...itemCall!, labels: { task: filed.id, source: "thr_w1" } }),
		).task as WireMessage;
		must(await mcp(client, "lin", "set_task_needs", { id: filed.id, needs: [item.id] }));
		await until(() => board.p.task(filed.id, Date.now())?.status.is === "waiting_on_you", "LIN-1 waiting on the item");
		must(await mcp(client, "lin", "set_task_needs", { id: filed.id, needs: [] }));
		must(await mcp(client, "lin", "cancel_task", { id: item.id, reason: "Not needed after all" }));
		await until(() => board.p.task(filed.id, Date.now())?.state === "ready", "LIN-1 ready again");
		must(await mcp(client, "lin", "block_task", { id: filed.id, kind: "review", reason: "PR #42 is ready to review" }));
		await until(() => board.p.task(filed.id, Date.now())?.state === "blocked", "the review hold");
		await board.answer({ id: filed.id, action: "looks_good", clientId: "click-key001" });
		await until(() => board.p.task(filed.id, Date.now())?.state === "ready", "the hold lifted");
		const done = must(await mcp(client, "lin", "claim_task", { id: filed.id })).claim as {
			epoch: number;
			token: string;
		};
		must(
			await mcp(client, "lin", "complete_task", {
				id: filed.id,
				epoch: done.epoch,
				token: done.token,
				result: "Shipped in PR #42",
			}),
		);

		// Main's own items stay Main's: the orchestrator reads inbox/main and can't write there.
		const mainItem = must(
			await mcp(client, "main", "create_task", {
				...itemCall!,
				channel: "inbox/main",
				id: "main-own-item",
				labels: {},
			}),
		).task as WireMessage;
		const intoMain = await mcp(client, "lin", "create_task", {
			...itemCall!,
			channel: "inbox/main",
			id: "lin-in-main",
		});
		expect(!intoMain.ok && intoMain.text).toMatch(/forbidden|403/);
		const cancelMain = await mcp(client, "lin", "cancel_task", { id: mainItem.id, reason: "Not mine" });
		expect(cancelMain.ok).toBe(false);
		expect(must(await mcp(client, "lin", "read_thread", { id: mainItem.id }))).toBeTruthy();

		const all = await client.allTasks(who.user(), "tasks/lin");
		expect(all.map((t) => t.message.id)).toEqual([filed.id]);
		const summary = await until(
			() => (board.p.task(filed.id, Date.now())?.status.is === "done" ? board.p.task(filed.id, Date.now()) : null),
			"LIN-1 done",
		);
		expect(summary.key).toBe(key);
		const detail = await board.detail(filed.id);
		expect(detail.outcomes.map((o) => [o.kind, o.thread])).toContainEqual(["pr", "thr_w1"]);
	});
});
