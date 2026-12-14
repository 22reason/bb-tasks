// The first inbox write on a cold board: our three schemas registered and the inbox rules on,
// then wrangler dev restarted on the same state. The readiness probe fetches a static asset,
// which doesn't run the Worker, so the timed write is the first request the Worker, the board's
// DO and its compiled patterns see (workerd may load the Worker's script at startup). Times a
// valid item and a worst-case one (the message near OB's 10,000-character cap, every checked
// field near its maxLength), cold and then warm. It runs in its own vitest project after the
// others, so nothing else competes for the CPU. Wall time from this process on local workerd:
// compare runs, not production CPU.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import askSchema from "../../schemas/bb.ask@1.json";
import { check } from "../../server/board/schema-check";
import { ObClient } from "../../server/board/client";
import { type AskInput, CHANNEL, encodeAskText, askBlock } from "../../server/board/vocab";
import { registerSchemas, setRules } from "../../server/setup";
import { mintPrincipals, type Running, startOb } from "./ob.setup";

const dir = mkdtempSync(join(tmpdir(), "bb-tasks-cold-"));
const state = join(dir, "state");
const secret = randomBytes(24).toString("hex");
const BOARD = "cold";
let running: Running | null = null;
afterAll(async () => {
	await running?.stop();
	rmSync(dir, { recursive: true, force: true });
});

const VALID: AskInput = {
	kind: "decision",
	ask: "Where should receipt photos live?",
	why: "The receipt view stores a photo per receipt. Phone storage is free but photos vanish with the app.",
	options: [
		{ label: "Keep photos on the phone", detail: null },
		{ label: "Upload photos to R2", detail: null },
	],
	pick: 1,
};

/** Text that runs every pattern a long way without matching: near-misses of each vague form. */
const filler = (n: number) => {
	const piece = "see thx /a/b- etc_ todox <x .. somewherex ";
	return piece
		.repeat(Math.ceil(n / piece.length))
		.slice(0, n)
		.trimEnd();
};
const sentence = (n: number) => `${filler(n - 1)}.`.replace(/^s/, "S");

function worst(budget: number): AskInput {
	const step = (value: number, command: number) => ({
		do: filler(160),
		where: `https://lumen.test/${filler(300 - 19).replaceAll(" ", "-")}`,
		values: [{ label: filler(120), value: filler(value) }],
		command: filler(command),
		check: filler(160),
	});
	// A secret item, so the names pattern runs too: 30 names of 100 characters.
	const names = Array.from({ length: 30 }, (_, i) => `RECEIPTS_TOKEN_${i}_${"A1_".repeat(40)}`.slice(0, 100));
	const base = (value: number, command: number): AskInput => ({
		kind: "secret",
		ask: filler(119),
		why: [sentence(118), sentence(118), sentence(118), sentence(118)].join(" "),
		steps: [step(value, command)],
		secret: { names, writeEnv: filler(300), purpose: filler(300), thread: null },
	});
	// Grow the step's value, then its command, to just under the cap.
	let value = 1;
	let command = 1;
	while (value + 50 <= 2000 && encodeAskText(base(value + 50, command), null).length <= budget) value += 50;
	while (command + 10 <= 4000 && encodeAskText(base(value, command + 10), null).length <= budget) command += 10;
	return base(value, command);
}

type Timing = { label: string; cold: number[]; warm: number[]; chars: number };
const ms = (n: number) => `${n.toFixed(1)} ms`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function boot(): Promise<ObClient> {
	running = await startOb(state, secret, { build: false, probe: "/index.html" });
	return new ObClient({ url: running.origin, board: BOARD });
}

describe("a cold board's first inbox write", () => {
	it("times a valid item and a worst-case one, cold and warm", async () => {
		running = await startOb(state, secret, { build: false });
		const env = await mintPrincipals(running.origin, secret);
		const user = { token: env.tokens.user };
		const orch = { token: env.tokens.orch, profile: "lin" };
		const setup = new ObClient({ url: running.origin, board: BOARD });
		await setup.createBoard(user, BOARD);
		expect(Object.values(await registerSchemas(setup, user))).toEqual(["registered", "registered", "registered"]);
		await setRules(setup, user, true);
		await running.stop();

		const bad = worst(9_990);
		// The same check in this process with re2js: the first call compiles every pattern.
		const t0 = performance.now();
		expect(check(askSchema.schema as never, askBlock(bad))).toBeNull();
		const firstCheck = performance.now() - t0;
		const t1 = performance.now();
		check(askSchema.schema as never, askBlock(bad));
		const nextCheck = performance.now() - t1;
		const cases: { label: string; ask: AskInput }[] = [
			{ label: "valid decision", ask: VALID },
			{ label: "worst case", ask: bad },
		];
		const out: Timing[] = [];
		let n = 0;
		for (const c of cases) {
			const text = encodeAskText(c.ask, null);
			expect(text.length).toBeLessThanOrEqual(10_000);
			const t: Timing = { label: c.label, cold: [], warm: [], chars: text.length };
			const write = async (client: ObClient) => {
				const at = performance.now();
				const r = await client.createTask(orch, {
					channel: CHANNEL.inbox("lin"),
					text,
					id: `cold-${++n}`,
					hold: { kind: c.ask.kind, reason: "Timing" },
				});
				const took = performance.now() - at;
				expect(r.task.task?.state).toBe("blocked");
				return took;
			};
			for (let round = 0; round < 3; round++) {
				const client = await boot();
				t.cold.push(await write(client));
				if (round === 2) for (let i = 0; i < 20; i++) t.warm.push(await write(client));
				await running!.stop();
				running = null;
			}
			out.push(t);
		}
		const lines = out.map(
			(t) =>
				`${t.label} (${t.chars} chars): cold ${t.cold.map(ms).join(", ")} (median ${ms(median(t.cold))}); warm median ${ms(median(t.warm))}, max ${ms(Math.max(...t.warm))}`,
		);
		lines.push(
			`re2js check of the worst case in node: first call (compiles the patterns) ${ms(firstCheck)}, next ${ms(nextCheck)}`,
		);
		console.log(lines.join("\n"));
		if (process.env.COLD_OUT) appendFileSync(process.env.COLD_OUT, `${lines.join("\n")}\n`);
	}, 600_000);
});
