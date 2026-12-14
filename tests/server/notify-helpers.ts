// The notifier tests' fake bb and match pump.
import type { Notifier, Sender } from "../../server/notify";
import { freshBoard, openBoard, project, until } from "./helpers";

export type Sent = { thread: string; text: string };

/** A fake bb threads.send that records what it was given. `fail` makes the next n sends throw. */
export function fakeSender(fail = 0): { send: Sender; sent: Sent[] } {
	const sent: Sent[] = [];
	let left = fail;
	return {
		sent,
		send: async (thread, text) => {
			if (left > 0) {
				left--;
				throw new Error("bb is restarting");
			}
			sent.push({ thread, text });
			return { status: "started", queued: null };
		},
	};
}

/** Pulls and handles matches until `done` holds. */
export async function pump(n: Notifier, done: () => boolean, what: string, ms = 30_000) {
	await until(
		async () => {
			await n.pullOnce(1);
			return done();
		},
		what,
		ms,
	);
}

export async function setup() {
	const client = await freshBoard();
	const board = await openBoard(client);
	await project(board, "proj_lin", "Linden");
	return { client, board };
}

/** Handles matches until OB has none left to hand out (two empty pulls in a row). */
export async function drain(n: Notifier) {
	let empty = 0;
	for (let i = 0; i < 50 && empty < 2; i++) empty = (await n.pullOnce(1)) === 0 ? empty + 1 : 0;
}
