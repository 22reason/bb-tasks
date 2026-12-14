// Plugin settings and provisioning OB for bb Tasks. Every step is idempotent.
//
//   step                  call                                              as
//   schemas               POST /_ob/schemas  bb.ask@1, bb.legacy-ask@1,      the user (manage at *)
//                         bb.answer@1 (R1: takes `pattern`)
//   numbering             POST /_ob/rules {channel, root: {number: true}}   the user
//                         for tasks/ and inbox/, so keys exist
//   config, orders        roots in bb/config and bb/orders                  the user
//   registry              a root per bb project in bb/projects              the plugin
//   rules (switch)        tasks/: roots are tasks; inbox/: roots are tasks  the user
//                         created held with a bb.ask@1 block
//   MCP entry             shown as one command for the user to run; the plugin never edits ~/.claude.json
//
// Tokens live in the plugin's secret settings (a 0600 file, never the database, never sent to
// the app). Principals and their tokens are made by an OB admin; see docs/setup.md.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import answerSchema from "../schemas/bb.answer@1.json";
import askSchema from "../schemas/bb.ask@1.json";
import legacySchema from "../schemas/bb.legacy-ask@1.json";
import type { Identity, ObClient, Rule, SchemaDef } from "./board/client";
import { SCHEMA } from "./board/vocab";

export const SETTINGS = {
	url: {
		type: "string",
		label: "open-board URL",
		description: "Where OB runs, like https://ob.example.com. The board is named below.",
	},
	board: { type: "string", label: "Board", description: "The OB board bb Tasks lives on.", default: "bb" },
	userToken: {
		type: "string",
		secret: true,
		label: "Your OB token",
		description: "An admin token of yours. The plugin writes your answers with it.",
	},
	botToken: {
		type: "string",
		secret: true,
		label: "Plugin token (bb-tasks)",
		description: "ob:bot:bb-tasks: the plugin's own writes and its watchers.",
	},
	mainToken: {
		type: "string",
		secret: true,
		label: "Main's token (bb-main)",
		description: "ob:bot:bb-main, handed to Main's thread only.",
	},
	orchToken: {
		type: "string",
		secret: true,
		label: "Orchestrators' token (bb-orch)",
		description: "ob:bot:bb-orch, handed to each registered orchestrator's thread.",
	},
	rules: {
		type: "boolean",
		label: "Inbox rules on OB",
		description: "Roots in inbox/ must be held tasks with a bb.ask@1 block.",
		default: false,
	},
	watchers: {
		type: "boolean",
		label: "Watchers",
		description: "Register the inbox and work watchers on OB.",
		default: false,
	},
	notifier: {
		type: "boolean",
		label: "Notifier",
		description: "Deliver the user's answers to the threads that asked.",
		default: false,
	},
	agents: {
		type: "boolean",
		label: "Agents",
		description: "Hand Main and orchestrators the bb-board skill, instructions and OB env.",
		default: false,
	},
	summaries: {
		type: "boolean",
		label: "Summaries",
		description: "Summarize work tasks with bb/config's summary model, in summarizer threads of this plugin's own.",
		default: false,
	},
} as const;

export type Settings = {
	url?: string;
	board: string;
	userToken?: string;
	botToken?: string;
	mainToken?: string;
	orchToken?: string;
	rules: boolean;
	watchers: boolean;
	notifier: boolean;
	agents: boolean;
	summaries: boolean;
};

export const SWITCHES = ["rules", "watchers", "notifier", "agents", "summaries"] as const;
export type Switch = (typeof SWITCHES)[number];

export function defineSettings(bb: BbPluginApi) {
	return bb.settings.define(SETTINGS);
}
export type SettingsHandle = ReturnType<typeof defineSettings>;

export function ready(s: Settings): s is Settings & { url: string; userToken: string; botToken: string } {
	return !!s.url && !!s.userToken && !!s.botToken;
}

/** What the user runs once on each machine that runs managed threads. No token in it. */
export const MCP_COMMAND =
	"claude mcp add --scope user --transport http board '${BOARD_MCP_URL}' --header 'Authorization: Bearer ${BOARD_TOKEN}' --header 'x-board-profile: ${BOARD_PROFILE}'";

/** The registered definitions, bundled with the plugin. schemas/gen.mjs writes them. */
export function schemaDefs(): SchemaDef[] {
	return [askSchema, legacySchema, answerSchema] as unknown as SchemaDef[];
}

export const NUMBERING: Rule[] = [
	{ channel: "tasks/", root: { number: true } },
	{ channel: "inbox/", root: { number: true } },
];
export const ENFORCED: Rule[] = [
	{ channel: "tasks/", root: { task: "task", number: true } },
	{ channel: "inbox/", root: { task: "held", blocks: [SCHEMA.ask], number: true } },
];

export async function registerSchemas(
	client: ObClient,
	admin: Identity,
): Promise<Record<string, "registered" | "outdated">> {
	const out: Record<string, "registered" | "outdated"> = {};
	for (const def of schemaDefs()) {
		const id = `${def.name}@${def.version}`;
		try {
			await client.registerSchema(admin, def);
			out[id] = "registered";
		} catch (error) {
			// Versions are immutable: a different definition under the same version is refused.
			if ((error as { code?: string }).code === "schema_immutable") out[id] = "outdated";
			else throw error;
		}
	}
	return out;
}

export async function schemaStatus(
	client: ObClient,
	who: Identity,
): Promise<Record<string, "registered" | "missing" | "outdated">> {
	const have = await client.schemas(who).catch(() => ({ schemas: [] }));
	const out: Record<string, "registered" | "missing" | "outdated"> = {};
	for (const def of schemaDefs()) {
		const found = have.schemas.find(
			(s) =>
				(s.id ?? `${s.name}@${s.version}`) === `${def.name}@${def.version}` ||
				(s.name === def.name && s.version === def.version),
		);
		out[`${def.name}@${def.version}`] = !found
			? "missing"
			: found.schema && canonical(found.schema) !== canonical(def.schema)
				? "outdated"
				: "registered";
	}
	return out;
}

export async function setRules(client: ObClient, admin: Identity, on: boolean): Promise<void> {
	for (const rule of on ? ENFORCED : NUMBERING) await client.setRule(admin, rule);
}

export async function rulesOn(client: ObClient, who: Identity): Promise<boolean> {
	try {
		const { rules } = await client.rules(who);
		const inbox = rules.find((r) => r.channel === "inbox/");
		return !!inbox?.root.blocks?.includes(SCHEMA.ask) && inbox.root.task === "held";
	} catch {
		return false;
	}
}

export function canonical(value: unknown): string {
	return JSON.stringify(value, (_k, v) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: v,
	);
}
