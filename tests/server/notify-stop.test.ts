// The notifier against the local OB with one OB write held open: a slow match holds no other
// delivery up, stop() returns at once and aborts what is in flight, and nothing reaches bb
// after stop().
import { afterEach, describe, expect, it } from "vitest";
import type { Board } from "../../server/board/board";
import { ObClient } from "../../server/board/client";
import { Notifier } from "../../server/notify";
import { fileItem, freshBoard, ob, openBoard, project, until } from "./helpers";
import { fakeSender } from "./notify-helpers";

const open: { board: Board; n: Notifier; gate: Gate }[] = [];
afterEach(async () => {
	for (const o of open.splice(0)) {
		o.gate.releaseAll();
		await o.n.stop();
		o.board.close();
	}
});

type Gate = ReturnType<typeof gate>;

/** A fetch that holds the first `holds` receipt writes ("sending") until released or aborted. */
function gate(holds: number) {
	let left = holds;
	const held: (() => void)[] = [];
	return {
		hits: 0,
		releaseAll() {
			for (const r of held.splice(0)) r();
		},
		fetch(this: { hits: number }, url: string | URL | Request, init?: RequestInit) {
			const path = new URL(String(url)).pathname;
			const sending = init?.method === "POST" && path.endsWith("/labels") && String(init.body).includes("sending");
			if (!sending || left <= 0) return fetch(url, init);
			left--;
			this.hits++;
			return new Promise<Response>((resolve, reject) => {
				const signal = init?.signal;
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				held.push(() => {
					if (!signal?.aborted) resolve(fetch(url, init));
				});
			});
		},
	};
}

async function setup(holds: number) {
	const base = await freshBoard();
	const g = gate(holds);
	const client = new ObClient({ url: ob().url, board: base.board, fetch: g.fetch.bind(g) as typeof fetch });
	const board = await openBoard(client);
	await project(board, "proj_lin", "Linden");
	const fake = fakeSender();
	const n = new Notifier(board, fake.send);
	open.push({ board, n, gate: g });
	await n.register();
	return { base, board, g, fake, n };
}

async function answered(board: Board, base: ObClient, clientId: string) {
	const item = await fileItem(base, "lin", null);
	await until(() => board.p.item(item.id, Date.now()), "the item");
	await board.answer({ id: item.id, action: "pick", option: 1, clientId });
	return item;
}

describe("the notifier with an OB write held open", () => {
	it("delivers the next answer while an earlier one is still waiting on OB", async () => {
		const { base, board, g, fake, n } = await setup(1);
		n.start();
		await answered(board, base, "click-s001");
		await until(() => g.hits === 1, "the first receipt held");
		await answered(board, base, "click-s002");
		await until(() => fake.sent.length === 1, "the second answer delivered", 10_000);
		expect(g.hits).toBe(1);
	}, 30_000);

	it("stops at once, aborting the held write, and sends nothing after stop()", async () => {
		const { base, board, g, fake, n } = await setup(1);
		n.start();
		await answered(board, base, "click-s003");
		await until(() => g.hits === 1, "the receipt held");

		const t0 = Date.now();
		let stopped = false;
		const stopping = n.stop().then(() => {
			stopped = true;
		});
		await until(() => stopped, "stop() to return", 3_000);
		expect(Date.now() - t0).toBeLessThan(3_000);
		g.releaseAll();
		await stopping;
		// Whatever was in flight had its chance to send by now.
		await new Promise((r) => setTimeout(r, 500));
		expect(fake.sent).toEqual([]);
	}, 30_000);
});
