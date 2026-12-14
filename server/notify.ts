// The answer path (ADR 0001, docs/answer-path.md). When the user acts, the bb thread that
// owns the item or task learns of it, at least once, across plugin restarts. OB holds the
// queue: the plugin's principal registers two watchers, inbox (tail inbox/) and work (tail
// tasks/), and pulls their matches. Per match: route() decides, the notifier finishes the
// state change if the UI's second write never landed, sends with bb.sdk.threads.send in
// mode auto, writes the receipt labels on the user's reply as the watcher's profile (so a
// receipt never matches its own watcher), then acks. A crash before the ack hands the match
// out again; a reply that already carries a final receipt is acked without sending.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
	type DeliveryStatus,
	type Item,
	type LinkedThread,
	type TaskSummary,
	takesOutput,
	type ThreadId,
} from "../shared/model";
import { type Board, type Intent, outputOf, type Watcher } from "./board/board";
import { withoutBlocks } from "./board/blocks";
import { isObError, type MatchView, NOTIFY_LIMITS, type ObClient } from "./board/client";
import type { Projection } from "./board/projection";
import {
	decodeAnswerBlock,
	decodeDelivery,
	FINAL_DELIVERY,
	isInboxChannel,
	isTaskChannel,
	LABEL,
	oneLine,
	prose,
	SCHEMA,
	splitActor,
	type WireEvent,
	type WireMessage,
} from "./board/vocab";

export const WATCH = { inbox: { tail: "inbox/" }, work: { tail: "tasks/" } } as const;
/** OB retries an error ack after 1 s, doubling to 30 s, and gives up on the 5th. */
export const TRIES = 5;

// ---- routing (pure) ------------------------------------------------------------------------

export type Wake =
	| { is: "answer"; item: Item; words: string; reply: string; to: ThreadId }
	| { is: "agent"; item: Item; words: string; reply: string; to: ThreadId }
	| { is: "dismissed"; item: Item; reason: string; waiting: TaskSummary[]; reply: string; to: ThreadId }
	| { is: "held"; task: TaskSummary; hold: string; words: string; reply: string; to: ThreadId }
	| { is: "cancelled"; task: TaskSummary; reason: string; workers: LinkedThread[]; reply: string; to: ThreadId }
	| { is: "message"; about: { item: Item } | { task: TaskSummary }; text: string; reply: string; to: ThreadId }
	| { is: "fyi"; item: Item; words: string; task: TaskSummary; reply: string; to: ThreadId }
	| {
			is: "notice";
			about: { item: Item } | { task: TaskSummary };
			did: "unblocked" | "cancelled";
			reason: string | null;
			to: ThreadId;
	  };

export type Route =
	| { act: "skip"; why: string }
	| { act: "none"; why: string; reply: string | null }
	| { act: "wake"; wake: Wake; intent: Intent; root: string; reply: string | null };

/** The actor that made an event: the event's own, else the one the payload names, else the message's author. */
export function actorOfEvent(e: WireEvent): string | null {
	if (e.actor?.id) return e.actor.id;
	const by = (e.payload as { by?: { actor?: string } }).by;
	if (by?.actor) return by.actor;
	if (e.type.startsWith("message.") && e.message) return e.message.by.actor;
	return null;
}

/**
 * One event and the projection -> what the owner hears, and the OB state it implies. Only the
 * user's own actions wake anyone; everything agents and the plugin write is skipped.
 */
export function route(e: WireEvent, p: Projection, now: number): Route {
	const actor = actorOfEvent(e);
	if (!actor || splitActor(actor).principal !== p.principals.user) return { act: "skip", why: "not the user's" };
	const m = e.message;
	if (!m) return { act: "skip", why: "no message" };
	if (e.type === "message.posted") {
		if (!m.re || m.re === m.id) return { act: "skip", why: "a new thread, not an answer" };
		return replyRoute(m, p, now);
	}
	if ((e.type === "task.unblocked" || e.type === "task.canceled") && (!m.re || m.re === m.id)) {
		const target = p.routeOf(m.id);
		const did = e.type === "task.unblocked" ? "unblocked" : "cancelled";
		const reason = typeof e.payload.reason === "string" ? e.payload.reason : null;
		const item = p.item(m.id, now);
		const task = item ? null : p.task(m.id, now);
		if (!item && !task) return { act: "skip", why: "not on the board" };
		if (!target.thread) return { act: "none", why: target.why, reply: null };
		return {
			act: "wake",
			wake: { is: "notice", about: item ? { item } : { task: task! }, did, reason, to: target.thread },
			intent: { to: "none" },
			root: m.id,
			reply: null,
		};
	}
	return { act: "skip", why: e.type };
}

function replyRoute(m: WireMessage, p: Projection, now: number): Route {
	const rootId = m.re!;
	const root = p.roots.get(rootId);
	if (!root?.task) return { act: "skip", why: "a reply outside tasks and items" };
	const block = decodeAnswerBlock(m);
	const words = prose(m.text);
	const target = p.routeOf(rootId);
	const none = (why: string): Route => ({ act: "none", why, reply: m.id });
	if (isInboxChannel(root.channel)) {
		const item = p.item(rootId, now)!;
		if (item.bb) {
			// bb already acted in bb (approved, retried) before the reply was written. Tell the task's owner.
			const taskId = root.labels[LABEL.task];
			const task = taskId ? p.task(taskId, now) : null;
			const to = taskId ? p.routeOf(taskId).thread : null;
			if (!task || !to) return none("bb's own item, with no work task to tell");
			return {
				act: "wake",
				wake: { is: "fyi", item, words, task, reply: m.id, to },
				intent: { to: "none" },
				root: rootId,
				reply: m.id,
			};
		}
		if (!target.thread) return none(target.why);
		const to = target.thread;
		if (!block)
			return {
				act: "wake",
				wake: { is: "message", about: { item }, text: words, reply: m.id, to },
				intent: { to: "none" },
				root: rootId,
				reply: m.id,
			};
		if (block.action === "dismiss") {
			const reason = words.replace(/^Dismissed:\s*/, "");
			const waiting = [...(p.neededBy.get(rootId) ?? [])].flatMap((t) => {
				const s = p.task(t, now);
				return s && !["done", "failed", "cancelled"].includes(s.status.is) ? [s] : [];
			});
			return {
				act: "wake",
				wake: { is: "dismissed", item, reason, waiting, reply: m.id, to },
				intent: { to: "cancel", reason },
				root: rootId,
				reply: m.id,
			};
		}
		if (block.action === "cancel") return none("cancel on an item: dismiss is the item's");
		// What the user wrote, with only the answer block taken out: pasted output may itself be a block.
		const said = withoutBlocks(m.text, (id) => id === SCHEMA.answer);
		// The UI and inbox.answer refuse these; a reply written some other way stays unanswered.
		if (item.ask.needsOutput && takesOutput(block.action) && !outputOf(said, block.action))
			return none("the item needs the output and the answer has none");
		return {
			act: "wake",
			wake: { is: block.action === "agent" ? "agent" : "answer", item, words: said, reply: m.id, to },
			intent: { to: "unblock" },
			root: rootId,
			reply: m.id,
		};
	}
	if (isTaskChannel(root.channel)) {
		const task = p.task(rootId, now)!;
		if (!target.thread) return none(target.why);
		const to = target.thread;
		if (block?.action === "cancel") {
			const reason = words.replace(/^Cancelled:\s*/, "");
			return {
				act: "wake",
				wake: {
					is: "cancelled",
					task,
					reason,
					workers: task.threads.filter((t) => t.as === "worker"),
					reply: m.id,
					to,
				},
				intent: { to: "cancel", reason },
				root: rootId,
				reply: m.id,
			};
		}
		if (block && block.action !== "dismiss")
			return {
				act: "wake",
				wake: { is: "held", task, hold: root.task.blocked?.reason ?? "", words, reply: m.id, to },
				intent: { to: "unblock" },
				root: rootId,
				reply: m.id,
			};
		return {
			act: "wake",
			wake: { is: "message", about: { task }, text: words, reply: m.id, to },
			intent: { to: "none" },
			root: rootId,
			reply: m.id,
		};
	}
	return { act: "skip", why: "not a task channel" };
}

// ---- the text a thread receives ------------------------------------------------------------

const q = (s: string) => JSON.stringify(s);
function itemName(item: Item): string {
	return item.task
		? `${item.task.key} ${q(item.task.title)} (item #${item.id})`
		: `item #${item.id}${item.project ? ` in ${item.project.name}` : ""}`;
}
function taskName(task: TaskSummary): string {
	return `${task.key} ${q(task.title)}`;
}
const close = (id: string) =>
	`Then close the item: claim_task {"id":"${id}"}, then complete_task with that epoch and token and a one-line result. To ask the user more, block it again: block_task {"id":"${id}","kind":"decision","reason":"..."}.`;

export function wakeText(w: Wake): string {
	switch (w.is) {
		case "answer": {
			const raised = w.item.source ? `\nRaised by ${w.item.source}.` : "";
			return [
				`[bb-tasks] Answer for ${itemName(w.item)}, reply #${w.reply}`,
				`Q: ${w.item.ask.ask}`,
				`A: ${w.words}${raised}`,
				`Act on it. ${close(w.item.id)}`,
			].join("\n");
		}
		case "agent": {
			const steps = w.item.ask.steps.map((s, i) =>
				[
					`${i + 1}. ${s.do}`,
					`   Where: ${s.where}`,
					...s.values.map((v) => `   ${v.label}: ${v.value}`),
					...(s.command ? [`   Run: ${s.command}`] : []),
					`   Check: ${s.check}`,
				].join("\n"),
			);
			return [
				`[bb-tasks] The user asked an agent to do ${itemName(w.item)}, reply #${w.reply}`,
				`Q: ${w.item.ask.ask}`,
				...(steps.length ? ["Steps:", ...steps] : []),
				...(w.words && w.words !== "Ask an agent to do it." ? [`Note: ${w.words}`] : []),
				`Do them yourself or with a worker. ${close(w.item.id)}`,
			].join("\n");
		}
		case "dismissed":
			return [
				`[bb-tasks] Dismissed: ${itemName(w.item)}, reply #${w.reply}`,
				`The user dismissed ${q(w.item.ask.ask)}: ${w.reason}`,
				w.waiting.length
					? `${w.waiting.map((t) => t.key).join(", ")} still ${w.waiting.length === 1 ? "needs" : "need"} it, so ${w.waiting.length === 1 ? "it stays" : "they stay"} waiting. Re-plan: drop #${w.item.id} with set_task_needs, or file a new item and put that in the needs instead.`
					: "Nothing waits on it. Re-plan if the work needed it.",
			].join("\n");
		case "held":
			return [
				`[bb-tasks] Answer on ${taskName(w.task)}, reply #${w.reply}`,
				`Held for: ${w.hold}`,
				`A: ${w.words}`,
				`The hold is lifted. Carry on; when it's done: claim_task {"id":"${w.task.id}"}, then complete_task with a one-line result.`,
			].join("\n");
		case "cancelled":
			return [
				`[bb-tasks] Cancelled: ${taskName(w.task)}, reply #${w.reply}`,
				`The user cancelled it: ${w.reason}`,
				w.workers.length
					? `Stop its workers: ${w.workers.map((t) => t.thread).join(", ")}.`
					: "It has no workers to stop.",
			].join("\n");
		case "message": {
			const about = "item" in w.about ? itemName(w.about.item) : taskName(w.about.task);
			return [`[bb-tasks] Message about ${about}, reply #${w.reply}`, q(w.text)].join("\n");
		}
		case "fyi":
			return [
				`[bb-tasks] For ${taskName(w.task)}: the user answered bb's item #${w.item.id}`,
				`Q: ${w.item.ask.ask}`,
				`A: ${w.words}`,
				"bb acted on it already. Nothing to close.",
			].join("\n");
		case "notice": {
			const about = "item" in w.about ? itemName(w.about.item) : taskName(w.about.task);
			const id = "item" in w.about ? w.about.item.id : w.about.task.id;
			return [
				`[bb-tasks] The user ${w.did} ${about} outside bb Tasks, with no answer${w.reason ? `: ${w.reason}` : ""}.`,
				`Read its thread to see why: read_thread {"id":"${id}"}.`,
			].join("\n");
		}
	}
}

// ---- the loop --------------------------------------------------------------------------------

export type Sent = { status: Extract<DeliveryStatus, "started" | "queued" | "steered">; queued: string | null };
export type Sender = (thread: ThreadId, text: string) => Promise<Sent>;

/** bb.sdk.threads.send in mode auto: starts, queues or steers a turn. Steered when the thread was working. */
export function bbSender(bb: BbPluginApi, glyph: (t: ThreadId) => string): Sender {
	return async (threadId, text) => {
		const before = glyph(threadId);
		const r = await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
		if (r.delivery === "queued") return { status: "queued", queued: r.queuedMessage.id };
		return { status: before === "working" ? "steered" : "started", queued: null };
	};
}

export type Handled = { match: string; outcome: "skipped" | "sent" | "duplicate" | "none" | "failed"; why: string };

/**
 * Pulls matches and handles each on its own, so a slow one holds nothing else up. Its OB calls
 * retry for seconds (OB hands an unacked match out again), and stop() aborts them and their
 * waits: nothing is sent to bb after stop().
 */
export class Notifier {
	private running = false;
	private loop: Promise<void> | null = null;
	private stopper = new AbortController();
	/** OB as the notifier calls it: NOTIFY_LIMITS, aborted by stop(). */
	private ob: ObClient;
	private readonly inflight = new Set<Promise<Handled>>();
	/** queued bb message id -> the reply it carried, for dispatched and cancelled receipts. */
	readonly queued = new Map<string, { reply: string; watcher: Watcher; thread: ThreadId }>();
	readonly handled: Handled[] = [];

	constructor(
		private readonly board: Board,
		private readonly send: Sender,
		private readonly log: (message: string) => void = () => {},
	) {
		this.ob = board.client.scoped({ ...NOTIFY_LIMITS, signal: this.stopper.signal });
	}

	get who() {
		return { token: this.board.tokens.bot };
	}

	/** POST /watchers replaces the registration: the same body is a no-op. Watchers start at the head. */
	async register(): Promise<void> {
		await this.board.client.registerWatchers(this.who, { inbox: { ...WATCH.inbox }, work: { ...WATCH.work } });
	}

	async unregister(): Promise<void> {
		await this.board.client.registerWatchers(this.who, {});
	}

	start(): void {
		if (this.running) return;
		if (this.stopper.signal.aborted) {
			this.stopper = new AbortController();
			this.ob = this.board.client.scoped({ ...NOTIFY_LIMITS, signal: this.stopper.signal });
		}
		this.running = true;
		this.loop = this.run();
	}

	/** Aborts the long poll and every call in flight, then waits for the handlers to finish. */
	async stop(): Promise<void> {
		this.running = false;
		this.stopper.abort(new Error("the notifier stopped"));
		await this.loop?.catch(() => {});
		this.loop = null;
		await Promise.allSettled([...this.inflight]);
	}

	private get off() {
		return this.stopper.signal.aborted;
	}

	get active() {
		return this.running;
	}

	private async run(): Promise<void> {
		let backoff = 1000;
		while (this.running) {
			try {
				await this.pull(25);
				backoff = 1000;
			} catch (error) {
				if (!this.running) return;
				this.log(`notifier pull: ${error instanceof Error ? error.message : String(error)}`);
				await new Promise((r) => setTimeout(r, backoff));
				backoff = Math.min(30_000, backoff * 2);
			}
		}
	}

	/** One GET /watchers/matches, and every match it handed out handled. */
	async pullOnce(wait = 0): Promise<number> {
		const { matches, done } = await this.pullAll(wait);
		await done;
		return matches;
	}

	/** One GET /watchers/matches; the loop pulls again without waiting for the handlers. */
	private async pull(wait: number): Promise<number> {
		return (await this.pullAll(wait)).matches;
	}

	private async pullAll(wait: number) {
		const { matches } = await this.board.client.matches(this.who, { wait, limit: 50 }, this.stopper.signal);
		// One match per (watcher, thread) at a time, each under its lease: these are independent.
		const done = Promise.all(
			matches.map((m) => {
				const h = this.handle(m);
				this.inflight.add(h);
				void h.finally(() => this.inflight.delete(h));
				return h;
			}),
		);
		return { matches: matches.length, done };
	}

	/** Never throws: an error becomes ack {error}, which OB retries. */
	async handle(m: MatchView): Promise<Handled> {
		const watcher = (m.watcher === "work" ? "work" : "inbox") as Watcher;
		const done = (outcome: Handled["outcome"], why: string) => {
			const h = { match: m.id, outcome, why };
			this.handled.push(h);
			if (this.handled.length > 500) this.handled.shift();
			return h;
		};
		try {
			if (m.event.message) this.board.onEvent(m.event);
			const r = route(m.event, this.board.p, this.board.now());
			if (r.act === "skip") {
				await this.ob.ack(this.who, m.id, { lease: m.lease, skip: true });
				return done("skipped", r.why);
			}
			if (r.act === "none") {
				if (r.reply)
					await this.board.recordDelivery(r.reply, watcher, { status: "skipped", thread: null, error: r.why }, this.ob);
				await this.ob.ack(this.who, m.id, { lease: m.lease });
				return done("none", r.why);
			}
			const result = await this.deliver(r, watcher, m.attempt, m.event.cursor, this.ob);
			await this.ob.ack(this.who, m.id, { lease: m.lease });
			return done(result, r.wake.is);
		} catch (error) {
			const message = this.off ? "the notifier stopped" : error instanceof Error ? error.message : String(error);
			if (!this.off) this.log(`notifier: match ${m.id} attempt ${m.attempt}: ${message}`);
			// After stop() the calls above are aborted: hand the match back with one quick ack, or
			// OB holds it until the lease runs out.
			const ack = this.off ? this.board.client.scoped({ retryFor: 0, callTimeout: 3_000 }) : this.ob;
			try {
				await ack.ack(this.who, m.id, { lease: m.lease, error: oneLine(message, 2000) });
			} catch (ackError) {
				if (!isObError(ackError, "stale_lease", "no_match")) this.log(`notifier ack: ${String(ackError)}`);
			}
			return done("failed", message);
		}
	}

	/**
	 * State change, send, receipt. A bare unblock or cancel by the user only becomes a notice
	 * when no answer reply came right before it (the UI writes the reply first).
	 */
	private async deliver(
		r: Extract<Route, { act: "wake" }>,
		watcher: Watcher,
		attempt: number,
		cursor: string,
		c: ObClient,
	): Promise<"sent" | "duplicate" | "none"> {
		if (r.reply) {
			const now = await this.board.fetchMessage(r.reply, c);
			this.board.onEvent({
				cursor: now.id,
				type: "message.labeled",
				createdAt: now.editedAt ?? now.createdAt,
				payload: {},
				message: now,
			});
			const d = decodeDelivery(now.labels);
			if (d && FINAL_DELIVERY.includes(d.status)) return "duplicate";
		} else if (r.wake.is === "notice" && (await this.answeredBefore(r.root, cursor, c))) return "none";
		await this.board.ensureState(r.root, r.intent, watcher, c);
		if (this.off) throw new Error("the notifier stopped");
		try {
			if (r.reply) await this.board.recordDelivery(r.reply, watcher, { status: "sending", thread: r.wake.to }, c);
			// Checked again right before the send: stop() may have come during the receipt.
			if (this.off) throw new Error("the notifier stopped");
			const sent = await this.send(r.wake.to, wakeText(r.wake));
			if (sent.queued && r.reply) this.queued.set(sent.queued, { reply: r.reply, watcher, thread: r.wake.to });
			if (r.reply) await this.board.recordDelivery(r.reply, watcher, { status: sent.status, thread: r.wake.to }, c);
			return "sent";
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (r.reply && !this.off)
				await this.board
					.recordDelivery(
						r.reply,
						watcher,
						{
							status: "failed",
							thread: r.wake.to,
							// OB counts attempts from 0 and gives up after the TRIES-th.
							error: attempt >= TRIES - 1 ? `gave up: ${message}` : message,
						},
						c,
					)
					.catch(() => {});
			throw error;
		}
	}

	/**
	 * Was there an answer reply by the user after the task event before the matched one (at
	 * `cursor`), and before it? Bounded by the matched event, not the newest: OB writes task.ready
	 * with an unblock, and agents claim before a delayed match comes in.
	 */
	private async answeredBefore(rootId: string, cursor: string, c: ObClient): Promise<boolean> {
		const at = Number(cursor);
		const { events } = await c.events(this.board.bot("bb"), { re: rootId, last: 100 });
		const prev = events
			.filter((e) => e.type.startsWith("task.") && e.type !== "task.renewed" && Number(e.cursor) < at)
			.pop();
		return events.some(
			(e) =>
				e.type === "message.posted" &&
				e.message?.re === rootId &&
				Number(e.cursor) < at &&
				(!prev || Number(e.cursor) > Number(prev.cursor)) &&
				e.message.by.principal === this.board.principals.user &&
				decodeAnswerBlock(e.message) !== null,
		);
	}

	/**
	 * The UI's Send again on a failed delivery: handle the reply directly, outside OB's queue.
	 * A reply with a final receipt is not sent again.
	 */
	async redeliver(
		replyId: string,
	): Promise<{ status: DeliveryStatus; thread: ThreadId | null; at: number; error: string | null }> {
		// The UI waits on this: the UI's limits, under bb's RPC timeout.
		const c = this.board.ui;
		const reply = await this.board.fetchMessage(replyId, c);
		this.board.onEvent({
			cursor: reply.id,
			type: "message.labeled",
			createdAt: reply.createdAt,
			payload: {},
			message: reply,
		});
		const r = route(
			{
				cursor: reply.id,
				type: "message.posted",
				createdAt: reply.createdAt,
				payload: {},
				message: reply,
				actor: { id: reply.by.actor, kind: "person", handle: "", name: "" },
			},
			this.board.p,
			this.board.now(),
		);
		const watcher: Watcher = isTaskChannel(reply.channel) ? "work" : "inbox";
		if (r.act === "skip") throw new Error(`Nothing to send: ${r.why}.`);
		if (r.act === "none") {
			await this.board.recordDelivery(replyId, watcher, { status: "skipped", thread: null, error: r.why }, c);
		} else {
			await this.deliver(r, watcher, 1, reply.id, c);
		}
		const after = decodeDelivery((await this.board.fetchMessage(replyId, c)).labels);
		return after ?? { status: "skipped", thread: null, at: this.board.now(), error: null };
	}

	/** bb dispatched or dropped a queued message: update the receipt on the reply it carried. */
	async onQueued(queuedId: string, status: "dispatched" | "cancelled"): Promise<void> {
		const q = this.queued.get(queuedId);
		if (!q) return;
		this.queued.delete(queuedId);
		await this.board.recordDelivery(q.reply, q.watcher, {
			status,
			thread: q.thread,
			error: status === "cancelled" ? "bb dropped the queued message before the thread took it" : null,
		});
	}
}
