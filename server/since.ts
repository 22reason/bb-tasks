// What OB received after a cursor, for a rollback to the old plugin: every write the old
// plugin would need filed again. Read only. Records come from OB's event log in order; keys,
// asks and project prefixes come from the board as it is now.
//
// Kinds: item (created, answered, dismissed, resolved, cancelled, held again, edited, deleted),
// task (created, each state change, the user's answers, edited, linked, deleted), outcome (a
// reply with an outcome label), reply (any other reply on a task or an item), orders (a new
// version), registry (a project added, renamed or relabeled).

import type { Actor } from "../shared/model";
import type { Board } from "./board/board";
import { type Identity, isObError } from "./board/client";
import {
	actorOf,
	CHANNEL,
	decodeAnswer,
	decodeAnswerBlock,
	decodeAsk,
	decodeProject,
	decodeTaskText,
	HIDDEN_LABEL,
	isInboxChannel,
	isTaskChannel,
	LABEL,
	numberOf,
	oneLine,
	PROFILE,
	prose,
	type WireEvent,
	type WireMessage,
} from "./board/vocab";

export type SinceKind = "item" | "task" | "outcome" | "reply" | "orders" | "registry";
export type SinceRecord = {
	/** The event's cursor: a rerun from it starts after this record. */
	cursor: string;
	at: string;
	kind: SinceKind;
	/** LIN-7 for a work task, inbox/lin#3 for an item, the project's slug for the registry. */
	key: string;
	/** The root's message id. */
	id: string;
	what: string;
	by: string;
	/** Items: the question. */
	ask?: string;
	/** Items and held tasks: the user's answer in plain words. */
	answer?: string;
};
export type SinceReport = { board: string; from: string; head: string; records: SinceRecord[] };

const MAX = 300;

/** Every record after `cursor`, oldest first. */
export async function since(board: Board, cursor: string): Promise<SinceReport> {
	const who: Identity = { token: board.tokens.bot, profile: PROFILE.bb };
	// Read the whole range first: a root deleted inside it has lost its labels (its number, its
	// project's slug) by the time it's read, but an earlier event's snapshot still has them.
	const events: WireEvent[] = [];
	let after = cursor;
	for (;;) {
		// OB scans at most 200 log rows per call and returns only the events this token sees, so
		// a page can be empty mid-log. Its cursor is the last row it scanned: stop when it holds.
		const page = await board.client.events(who, { after });
		events.push(...page.events);
		if (page.cursor === after) break;
		after = page.cursor;
	}
	const run = new Run(board, who);
	for (const e of events) run.remember(e.message);
	const records: SinceRecord[] = [];
	for (const e of events) records.push(...(await run.record(e)));
	return { board: board.client.board, from: cursor, head: after, records };
}

class Run {
	private readonly fetched = new Map<string, WireMessage | null>();
	/** Each root's last labels seen with any: a deleted root keeps its key. */
	private readonly labels = new Map<string, Record<string, string>>();
	/** One-shot: the hold that comes with an item's creation. */
	private readonly created = new Set<string>();
	/** One-shot: the unblock that follows an answer. */
	private readonly answered = new Set<string>();
	/** One-shot: the cancel that follows a dismissal or a cancellation reply. */
	private readonly ended = new Set<string>();

	constructor(
		private readonly board: Board,
		private readonly who: Identity,
	) {
		for (const [id, m] of board.p.roots) this.remember(m, id);
	}

	remember(m: WireMessage | undefined, id = m?.id) {
		if (!m || !id || (m.re && m.re !== m.id) || !Object.keys(m.labels).length) return;
		this.labels.set(id, m.labels);
	}

	/**
	 * The root with labels. OB drops a deleted root's labels; when no event in the range saw
	 * them, its own post did: a message id is its post's place in the log.
	 */
	private async withLabels(m: WireMessage): Promise<WireMessage> {
		if (Object.keys(m.labels).length || (m.re && m.re !== m.id)) return m;
		let kept = this.labels.get(m.id);
		if (!kept && m.deleted && /^\d+$/.test(m.id)) {
			const page = await this.board.client.events(this.who, { re: m.id, after: String(Number(m.id) - 1) });
			const post = page.events.find((x) => x.type === "message.posted" && x.message?.id === m.id);
			kept = (post?.payload.labels as Record<string, string> | undefined) ?? {};
			this.labels.set(m.id, kept);
		}
		return kept && Object.keys(kept).length ? { ...m, labels: kept } : m;
	}

	private async rootOf(id: string): Promise<WireMessage | null> {
		let m = this.board.p.roots.get(id) ?? this.fetched.get(id);
		if (m === undefined) {
			try {
				m = (await this.board.client.thread(this.who, id, { limit: 1 })).message;
			} catch (error) {
				if (!isObError(error, "message_not_found", "not_found")) throw error;
				m = null;
			}
			this.fetched.set(id, m);
		}
		return m ? await this.withLabels(m) : null;
	}

	private by(e: WireEvent): string {
		const by = e.payload.by as { principal: string; profile: string | null } | undefined;
		// OB's own drafts (task.ready, task.expired) carry no by and no actor.
		if (!by && !e.actor) return "OB";
		return actorName(actorOf(by ?? e.actor!.id, this.board.principals, e.actor?.name));
	}

	private async keysOf(ids: string[]): Promise<string[]> {
		const out: string[] = [];
		for (const id of ids) {
			const root = await this.rootOf(id);
			out.push(root ? keyOf(this.board, root) : `#${id}`);
		}
		return out;
	}

	async record(e: WireEvent): Promise<SinceRecord[]> {
		const board = this.board;
		const m = e.message ? await this.withLabels(e.message) : undefined;
		const p = e.payload as {
			id?: string;
			reason?: string;
			result?: string;
			kind?: string | null;
			for?: string | null;
			needs?: string[];
		};
		const by = this.by(e);
		const base = (kind: SinceKind, root: WireMessage, what: string): SinceRecord => ({
			cursor: e.cursor,
			at: e.createdAt,
			kind,
			key: keyOf(board, root),
			id: root.id,
			what,
			by,
		});

		if (e.type.startsWith("task.")) {
			const root = m ?? (p.id ? await this.rootOf(p.id) : null);
			if (!root) return [];
			const verb = e.type.slice("task.".length);
			const reason = p.reason ?? p.result ?? null;
			let tail = reason ? `: ${oneLine(reason, MAX)}` : "";
			if (verb === "assigned") tail = ` to ${p.for ? actorName(actorOf(p.for, board.principals)) : "nobody"}`;
			if (verb === "needs_changed") {
				const keys = await this.keysOf(p.needs ?? []);
				return [base(isInboxChannel(root.channel) ? "item" : "task", root, `needs ${keys.join(", ") || "nothing"}`)];
			}
			if (verb === "blocked") this.answered.delete(root.id);
			if (isInboxChannel(root.channel)) {
				const ask = askOf(root);
				const withAsk = (r: SinceRecord) => [{ ...r, ...(ask ? { ask: ask.ask } : {}) }];
				if (verb === "created") {
					this.created.add(root.id);
					return withAsk(base("item", root, `created (${ask?.kind ?? "item"})`));
				}
				// Said already: the hold an item is created with, the unblock an answer makes, the
				// cancel a dismissal makes. Each is dropped once.
				if (verb === "blocked" && this.created.delete(root.id)) return [];
				this.created.delete(root.id);
				if (verb === "unblocked" && this.answered.delete(root.id)) return [];
				if (verb === "canceled" && this.ended.delete(root.id)) return [];
				const what =
					verb === "completed"
						? `resolved${tail}`
						: verb === "canceled"
							? `cancelled${tail}`
							: verb === "blocked"
								? `held again${p.kind ? ` (${p.kind})` : ""}${tail}`
								: `${verb}${tail}`;
				return withAsk(base("item", root, what));
			}
			if (isTaskChannel(root.channel)) {
				if (verb === "created") return [base("task", root, `created: ${title(root)}`)];
				if (verb === "canceled" && this.ended.delete(root.id)) return [];
				const kind = verb === "blocked" && p.kind ? ` (${p.kind})` : "";
				return [base("task", root, `${verb === "canceled" ? "cancelled" : verb}${kind}${tail}`)];
			}
			return [];
		}

		if (!m) return [];
		if (e.type === "message.posted" && m.re && m.re !== m.id) {
			const root = await this.rootOf(m.re);
			if (!root) return [];
			if (root.channel === CHANNEL.orders)
				return [{ ...base("orders", root, `new version: ${oneLine(prose(m.text), MAX)}`), key: "orders", id: m.id }];
			if (!root.task || (!isInboxChannel(root.channel) && !isTaskChannel(root.channel))) return [];
			const item = isInboxChannel(root.channel);
			const block = decodeAnswerBlock(m);
			if (block) {
				const answer = oneLine(decodeAnswer(m, actorOf(m.by, board.principals)).text, MAX);
				const ask = item ? askOf(root)?.ask : title(root);
				if (block.action === "dismiss" || block.action === "cancel") this.ended.add(root.id);
				else this.answered.add(root.id);
				const what =
					block.action === "dismiss"
						? "dismissed"
						: block.action === "cancel"
							? "cancelled"
							: `answered (${block.action})`;
				return [{ ...base(item ? "item" : "task", root, what), ...(ask ? { ask } : {}), answer }];
			}
			const outcome = m.labels[LABEL.outcome];
			if (outcome && !item) return [base("outcome", root, `${outcome}: ${oneLine(prose(m.text), MAX)}`)];
			return [base("reply", root, oneLine(prose(m.text), MAX))];
		}

		const isRoot = !m.re || m.re === m.id;
		if (!isRoot) return [];
		if (m.channel === CHANNEL.projects) {
			const project = decodeProject(m);
			const key = project?.slug ?? `#${m.id}`;
			const reg = (what: string): SinceRecord[] => [{ ...base("registry", m, what), key }];
			if (e.type === "message.posted")
				return reg(`added ${project?.name ?? prose(m.text)}${project ? ` (${describeProject(m.labels)})` : ""}`);
			if (e.type === "labels.changed") return reg(labelChange(e.payload, () => true));
			if (e.type === "message.edited") return reg(`renamed ${prose(m.text)}`);
			if (e.type === "message.deleted") return reg("removed");
			return [];
		}
		// A plain note in tasks/ or inbox/ is no task: OB keeps `task` on a deleted root.
		if (!m.task || (!isInboxChannel(m.channel) && !isTaskChannel(m.channel))) return [];
		const kind: SinceKind = isInboxChannel(m.channel) ? "item" : "task";
		if (e.type === "message.edited") {
			const ask = kind === "item" ? askOf(m) : null;
			return [
				{ ...base(kind, m, kind === "item" ? "edited" : `edited: ${title(m)}`), ...(ask ? { ask: ask.ask } : {}) },
			];
		}
		if (e.type === "message.deleted") return [base(kind, m, "deleted")];
		if (e.type === "labels.changed") {
			const what = labelChange(e.payload, (k) => k.startsWith(LABEL.linkPrefix) || !HIDDEN_LABEL.test(k));
			return what ? [base(kind, m, what)] : [];
		}
		return [];
	}
}

/** LIN-7 for a work task, inbox/lin#3 for an item, the channel alone when the number is gone. */
function keyOf(board: Board, root: WireMessage): string {
	if (isInboxChannel(root.channel)) {
		const n = numberOf(root);
		return n === null ? root.channel : `${root.channel}#${n}`;
	}
	return board.p.keyOf(root);
}

function askOf(root: WireMessage) {
	return decodeAsk(root, root.task?.blocked?.kind ?? null);
}

const title = (root: WireMessage) => oneLine(decodeTaskText(root.text).title, MAX);

function describeProject(labels: Record<string, string>): string {
	return [
		`slug ${labels[LABEL.slug]}`,
		labels[LABEL.prefix] ? `prefix ${labels[LABEL.prefix]}` : null,
		labels[LABEL.orch] ? `orchestrator ${labels[LABEL.orch]}` : null,
	]
		.filter(Boolean)
		.join(", ");
}

/** "set orch=thr_x; unset color", keeping only the keys `keep` takes. Empty when none are left. */
function labelChange(payload: Record<string, unknown>, keep: (key: string) => boolean): string {
	const set = Object.entries((payload.set as Record<string, string> | undefined) ?? {}).filter(([k]) => keep(k));
	const unset = ((payload.unset as string[] | undefined) ?? []).filter(keep);
	const parts = [
		set.length ? `set ${set.map(([k, v]) => `${k}=${v}`).join(", ")}` : null,
		unset.length ? `unset ${unset.join(", ")}` : null,
	].filter(Boolean);
	return parts.join("; ");
}

export function actorName(a: Actor): string {
	switch (a.is) {
		case "user":
			return `user ${a.name}`;
		case "main":
			return "Main";
		case "orchestrator":
			return `orchestrator ${a.slug}`;
		case "bb":
			return a.profile ? `bb Tasks (${a.profile})` : "bb Tasks";
		case "other":
			return a.name;
	}
}

/** One line per record, after a line that says what the list covers. */
export function sinceText(r: SinceReport): string {
	const head = `${r.records.length} record${r.records.length === 1 ? "" : "s"} on board ${r.board} after cursor ${r.from}, up to ${r.head}.`;
	const q = (s: string) => JSON.stringify(s);
	return [
		head,
		...r.records.map((x) =>
			[
				x.at,
				x.kind,
				x.key === `#${x.id}` ? x.key : `${x.key} (#${x.id})`,
				x.what,
				`by ${x.by}`,
				x.ask !== undefined ? `ask ${q(x.ask)}` : null,
				x.answer !== undefined ? `answer ${q(x.answer)}` : null,
			]
				.filter(Boolean)
				.join("  "),
		),
	].join("\n");
}
