// Builders for OB wire views, so unit tests feed the projection what OB would send.
import type { ObState } from "../../shared/model";
import { Projection, type ThreadInfo } from "../../server/board/projection";
import {
	type AskInput,
	CHANNEL,
	encodeAnswerText,
	encodeAskText,
	encodeTaskText,
	LABEL,
	type AnswerBlock,
	type Principals,
	projectLabels,
	type WireEvent,
	type WireMessage,
} from "../../server/board/vocab";

export const P: Principals = {
	user: "ob:user:ada",
	main: "ob:bot:bb-main",
	orch: "ob:bot:bb-orch",
	bb: "ob:bot:bb-tasks",
};
export const T0 = Date.parse("2026-11-20T09:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

let seq = 0;
export const nextId = () => `m${String(++seq).padStart(5, "0")}`;

export function by(principal: string, profile: string | null = null) {
	return { actor: profile ? `${principal}+${profile}` : principal, principal, profile };
}

export function msg(over: Partial<WireMessage> & { channel: string }): WireMessage {
	const id = over.id ?? nextId();
	return {
		id,
		text: "",
		re: null,
		labels: {},
		reactions: {},
		by: by(P.user),
		createdAt: iso(T0),
		editedAt: null,
		deleted: false,
		version: 1,
		revision: 1,
		blocks: [],
		...over,
	};
}

export function blocksOf(text: string): WireMessage["blocks"] {
	const out: WireMessage["blocks"] = [];
	for (const m of text.matchAll(/```json#([a-z.-]+)@(\d+)\n([\s\S]*?)\n```/g))
		out.push({ schema: m[1]!, version: Number(m[2]), data: JSON.parse(m[3]!) });
	return out;
}

export function registry(
	projectId: string,
	slug: string,
	prefix: string,
	extra: Record<string, string> = {},
): WireMessage {
	return msg({
		channel: CHANNEL.projects,
		text: `${prefix} project`,
		labels: { ...projectLabels({ projectId, slug, prefix, color: "#336699" }), ...extra },
		by: by(P.bb, "bb"),
	});
}

export function config(labels: Record<string, string>): WireMessage {
	return msg({ channel: CHANNEL.config, text: "bb Tasks configuration", labels });
}

export function task(
	slug: string,
	number: number,
	state: ObState,
	over: Partial<WireMessage> & {
		needs?: string[];
		blocked?: { kind: string | null; reason: string } | null;
		owner?: string;
	} = {},
): WireMessage {
	const { needs, blocked, owner, ...rest } = over;
	const who = owner ?? `${P.orch}+${slug}`;
	return msg({
		channel: CHANNEL.tasks(slug),
		text: encodeTaskText(`Task ${number}`, `Do thing ${number}`),
		by: by(P.orch, slug),
		...rest,
		labels: { [LABEL.number]: String(number), "board.task": state, ...(rest.labels ?? {}) },
		task: {
			state,
			owner: who,
			by: who,
			for: null,
			needs: needs ?? [],
			epoch: 0,
			claim: null,
			blocked: blocked ?? (state === "blocked" ? { kind: "review", reason: "Look at it" } : null),
			result: state === "completed" ? "Shipped" : null,
			reason: state === "failed" || state === "canceled" ? "Gave up" : null,
		},
	});
}

export function item(
	slug: string,
	ask: Partial<AskInput> & { kind: AskInput["kind"] },
	over: Partial<WireMessage> & { state?: ObState; owner?: { principal: string; profile: string | null } } = {},
): WireMessage {
	const { state = "blocked", owner = { principal: P.orch, profile: slug }, ...rest } = over;
	const input: AskInput = { ask: "Pick a storage place?", why: "Photos need a home.", options: [], pick: null, ...ask };
	const text = encodeAskText(input, null);
	const actor = owner.profile ? `${owner.principal}+${owner.profile}` : owner.principal;
	return msg({
		channel: CHANNEL.inbox(slug),
		text,
		blocks: blocksOf(text),
		by: by(owner.principal, owner.profile),
		...rest,
		labels: { "board.task": state, ...(rest.labels ?? {}) },
		task: {
			state,
			owner: actor,
			by: actor,
			for: null,
			needs: [],
			epoch: 0,
			claim: null,
			blocked: state === "blocked" ? { kind: input.kind, reason: input.ask } : null,
			result: state === "completed" ? "Handled" : null,
			reason: state === "canceled" ? "Not needed" : null,
		},
	});
}

export function reply(
	root: WireMessage,
	text: string,
	over: Partial<WireMessage> = {},
	block?: AnswerBlock,
): WireMessage {
	const body = block ? encodeAnswerText(text, block) : text;
	return msg({ channel: root.channel, re: root.id, text: body, blocks: blocksOf(body), ...over });
}

export function event(type: string, m: WireMessage, actor: string, payload: Record<string, unknown> = {}): WireEvent {
	return {
		cursor: nextId(),
		type,
		createdAt: iso(T0),
		payload,
		message: m,
		actor: { id: actor, kind: "person", handle: "x", name: "x" },
	};
}

export function threads(
	glyphs: Record<string, ReturnType<ThreadInfo["glyph"]>> = {},
	titles: Record<string, string> = {},
): ThreadInfo {
	return { glyph: (t) => glyphs[t] ?? "off", title: (t) => titles[t] ?? null, parent: () => null };
}

export function projection(msgs: WireMessage[], info: ThreadInfo = threads()): Projection {
	const p = new Projection(P, info, "Ada");
	for (const m of msgs) p.apply(m);
	return p;
}
