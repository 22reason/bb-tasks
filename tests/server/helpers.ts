// Shared setup for tests against the local OB that ob.setup.ts starts: a fresh board per test,
// provisioned the way Setup provisions it.
import { randomBytes } from "node:crypto";
import { inject } from "vitest";
import { Board, type Tokens } from "../../server/board/board";
import { type Identity, ObClient } from "../../server/board/client";
import { NO_THREADS, type ThreadInfo } from "../../server/board/projection";
import { type AskInput, CHANNEL, encodeAskText, LABEL, type WireMessage } from "../../server/board/vocab";
import { NUMBERING, registerSchemas, setRules } from "../../server/setup";

export const ob = () => inject("ob");

export function tokens(): Tokens {
	const t = ob().tokens;
	return { user: t.user, bot: t.bot, main: t.main, orch: t.orch };
}

export const who = {
	user: (): Identity => ({ token: ob().tokens.user }),
	orch: (slug: string): Identity => ({ token: ob().tokens.orch, profile: slug }),
	main: (): Identity => ({ token: ob().tokens.main, profile: "main" }),
	bot: (profile: string): Identity => ({ token: ob().tokens.bot, profile }),
};

export const boardName = (prefix = "t") => `${prefix}-${randomBytes(4).toString("hex")}`;

/** A new board with the schemas and numbering rules; rules enforcement as asked. */
export async function freshBoard(opts: { rules?: boolean; name?: string } = {}): Promise<ObClient> {
	const name = opts.name ?? boardName();
	const client = new ObClient({ url: ob().url, board: name });
	await client.createBoard(who.user(), name);
	await registerSchemas(client, who.user());
	await setRules(client, who.user(), !!opts.rules);
	if (!opts.rules) for (const r of NUMBERING) await client.setRule(who.user(), r);
	return client;
}

export async function openBoard(client: ObClient, threads: ThreadInfo = NO_THREADS, live = true): Promise<Board> {
	return Board.open({ client, tokens: tokens(), threads, live });
}

/** Polls until `fn` returns a value that isn't null, false or undefined. For projection catch-up. */
export async function until<T>(
	fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
	what: string,
	ms = 15_000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v !== null && v !== undefined && v !== false) return v;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

export const ASK: AskInput = {
	kind: "decision",
	ask: "Where should receipt photos live?",
	why: "The receipt view stores a photo per receipt. Phone storage is free but photos vanish with the app.",
	options: [
		{ label: "Keep photos on the phone", detail: null },
		{ label: "Upload photos to R2", detail: null },
	],
	pick: 1,
};

/** An action whose last step's output the filer needs back. */
export const OUTPUT_ASK: AskInput = {
	kind: "action",
	ask: "Check the SPF record for example.com",
	why: "Mail from the receipts service bounces. The SPF record decides which servers may send for the domain.",
	steps: [
		{
			do: "Look up the record",
			where: "/Users/ada/src/receipts",
			values: [],
			command: "dig +short TXT example.com",
			check: "It prints one line that starts with v=spf1",
		},
	],
	needsOutput: true,
};

/** A work task in tasks/<slug> as that project's orchestrator. */
export async function fileTask(
	client: ObClient,
	slug: string,
	title: string,
	labels: Record<string, string> = {},
): Promise<WireMessage> {
	const r = await client.createTask(who.orch(slug), {
		channel: CHANNEL.tasks(slug),
		text: `${title}\n\nDo ${title}.`,
		labels,
	});
	return r.task;
}

/** An item in inbox/<slug>, held, as the orchestrator files it over MCP. */
export async function fileItem(
	client: ObClient,
	slug: string,
	task: string | null,
	ask: AskInput = ASK,
	id?: string,
): Promise<WireMessage> {
	const r = await client.createTask(who.orch(slug), {
		channel: CHANNEL.inbox(slug),
		text: encodeAskText(ask, "Details: the worker's notes are in /abs/path/notes.md."),
		labels: task ? { [LABEL.task]: task, [LABEL.source]: "thr_w1" } : { [LABEL.source]: "thr_w1" },
		hold: { kind: ask.kind, reason: ask.ask },
		...(id ? { id } : {}),
	});
	return r.task;
}

/** The registry root for a project, with an orchestrator registered. */
export async function project(board: Board, projectId: string, name: string, orchestrator: string | null = "thr_orch") {
	const _p = await board.ensureProject(projectId, name);
	if (orchestrator) await board.setProject(projectId, name, { orchestrator });
	return board.p.projectById.get(projectId)!;
}
