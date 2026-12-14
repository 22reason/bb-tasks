// A crash before the ack: OB hands the match out again when the 5-minute watcher lease runs
// out. Slow on purpose (OB's lease is fixed), so it lives in its own file.
import { describe, expect, it } from "vitest";
import { decodeDelivery } from "../../server/board/vocab";
import { Notifier } from "../../server/notify";
import { fileItem, until, who } from "./helpers";
import { drain, fakeSender, pump, setup } from "./notify-helpers";

const LEASE_MS = 300_000;

describe("crash before ack", () => {
	it(
		"redelivers once: a match never handled is sent after the lease, a match sent but not acked is not sent again",
		async () => {
			// Board A: the server died after pulling the match, before sending.
			const a = await setup();
			const fakeA = fakeSender();
			const nA = new Notifier(a.board, fakeA.send);
			await nA.register();
			const itemA = await fileItem(a.client, "lin", null);
			await until(() => a.board.p.item(itemA.id, Date.now()), "item A");
			await drain(nA);
			await a.board.answer({ id: itemA.id, action: "pick", option: 1, clientId: "click-l001" });
			const lost = await until(
				async () => (await a.client.matches({ token: a.board.tokens.bot }, { wait: 1, limit: 10 })).matches[0],
				"A's answer match",
			);
			expect(lost.event.type).toBe("message.posted");

			// Board B: the server sent and wrote the receipt, then died before the ack.
			const b = await setup();
			const fakeB = fakeSender();
			// The notifier acks through its own scoped client: drop the first plain ack there.
			let dropped = 0;
			const scoped = b.board.client.scoped.bind(b.board.client);
			b.board.client.scoped = (limits) => {
				const c = scoped(limits);
				const ack = c.ack.bind(c);
				c.ack = async (...args) => {
					if (dropped === 0 && !args[2].skip && !args[2].error) {
						dropped++;
						throw new Error("crashed before the ack");
					}
					return ack(...args);
				};
				return c;
			};
			const nB = new Notifier(b.board, fakeB.send);
			await nB.register();
			const itemB = await fileItem(b.client, "lin", null);
			await until(() => b.board.p.item(itemB.id, Date.now()), "item B");
			await drain(nB);
			await b.board.answer({ id: itemB.id, action: "pick", option: 0, clientId: "click-l002" });
			await pump(nB, () => fakeB.sent.length === 1, "B's first send");
			expect(dropped).toBe(1);
			const replyB = (await b.client.allReplies(who.user(), itemB.id)).replies[0]!;
			expect(decodeDelivery(replyB.labels)?.status).toBe("started");

			// Nothing comes back before the lease runs out.
			const started = Date.now();
			expect((await a.client.matches({ token: a.board.tokens.bot }, { wait: 1, limit: 10 })).matches).toEqual([]);
			await new Promise((r) => setTimeout(r, LEASE_MS + 5_000 - (Date.now() - started)));

			await pump(nA, () => fakeA.sent.length === 1, "A's redelivery", 60_000);
			expect(fakeA.sent[0]!.thread).toBe("thr_orch");
			const replyA = (await a.client.allReplies(who.user(), itemA.id)).replies[0]!;
			expect(decodeDelivery(replyA.labels)).toMatchObject({ status: "started", thread: "thr_orch" });

			await pump(nB, () => nB.handled.some((h) => h.outcome === "duplicate"), "B's redelivered match", 60_000);
			expect(fakeB.sent).toHaveLength(1);

			for (let i = 0; i < 3; i++) await Promise.all([nA.pullOnce(1), nB.pullOnce(1)]);
			expect(fakeA.sent).toHaveLength(1);
			expect(fakeB.sent).toHaveLength(1);
			a.board.close();
			b.board.close();
		},
		LEASE_MS + 180_000,
	);
});
