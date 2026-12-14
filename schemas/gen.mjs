// Builds the block schemas bb Tasks registers on open-board: node schemas/gen.mjs
// bb.ask@1 says in JSON Schema what shared/steps.ts says in code. tests/unit/golden.test.ts
// checks both give the same verdict and names where they differ. Patterns need OB's
// /_ob/schemas (ADR 0001, R1) with patterns run by RE2 (re2js): linear time, no lookarounds, no
// backreferences, (?i:...) groups fine. Needs open-board feat/ob-schemas-rules-holds d7e1fc7 or later.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// The pattern strings are open-board's RE2-checked set for bb.ask@1 (the OB branch's
// re2/bb.ask-patterns.json), verbatim. OB builds one automaton per top-level alternative and
// caps a schema at 400,000 build steps and 16 distinct programs; this set uses about 197k and
// 15, plus SECRET_NAME for the 16th. So: no more patterns, and VAGUE stays flat, every phrase its own top-level alternative.
// Non-blank and minimum lengths are minLength, which costs no program.
const ONE_LINE = "^[^\\r\\n]+$";
const ONE_LINE_OR_EMPTY = "^[^\\r\\n]*$";
// Five or more sentences: four breaks, split the way steps.ts splits them.
const FIVE_SENTENCES = "(?:[.!?]\\s+[A-Z0-9\"'(][\\s\\S]*?){4}";
// steps.ts strips URLs and paths before it looks for vague words; RE2 has no lookbehind, so this
// can't. Phrases of several words can't sit inside a URL or path token anyway. Single words are
// guarded by neighbor classes; a full stop counts at the end or before a space ("Put it
// somewhere."). What differs from steps.ts is listed in the golden test.
const PHRASES =
	"(?i:\\bsee (?:the )?(?:details?|report|notes|thread|above|below|plan|doc)\\b)|(?i:\\b(?:details|report|notes) file\\b)|(?i:\\bin the (?:report|thread|chat|details)\\b)|(?i:\\bas (?:discussed|agreed|above|before|mentioned|usual)\\b)|(?i:\\b(?:the usual place|the right place|where needed)\\b)";
const WORDS = "(?i:(?:^|[^\\w./-])(?:tbd|todo|fixme|etc\\.?|somewhere|something)(?:$|[^\\w./-]|\\.(?:$|\\s)))";
const ANGLE = "<[^<>\\r\\n]+>";
const DOTS = "\\.\\.\\.|…";
const VAGUE = `${PHRASES}|${WORDS}|${ANGLE}|${DOTS}`;
const VAGUE_COMMAND = `${PHRASES}|${WORDS}|${DOTS}`;
const NOT_A_PLACE = "^\\s*(?i:it|there|here|the app|the console|the site|the file|online|bb)\\s*$";
const WHERE_NOT = `${NOT_A_PLACE}|${VAGUE}`;
// An env var name, as bb secret request takes it. OB's 16th program: agents write secret
// items to OB directly, so OB refuses a bad name, not the plugin.
const SECRET_NAME = "^[A-Za-z_][A-Za-z0-9_]*$";
const LINK = "https?:\\/\\/\\S|(?:^|\\s)[~\\/][\\w.@-]+\\/";
for (const [name, have, want] of [
	[
		"VAGUE",
		VAGUE,
		"(?i:\\bsee (?:the )?(?:details?|report|notes|thread|above|below|plan|doc)\\b)|(?i:\\b(?:details|report|notes) file\\b)|(?i:\\bin the (?:report|thread|chat|details)\\b)|(?i:\\bas (?:discussed|agreed|above|before|mentioned|usual)\\b)|(?i:\\b(?:the usual place|the right place|where needed)\\b)|(?i:(?:^|[^\\w./-])(?:tbd|todo|fixme|etc\\.?|somewhere|something)(?:$|[^\\w./-]|\\.(?:$|\\s)))|<[^<>\\r\\n]+>|\\.\\.\\.|…",
	],
	[
		"VAGUE_COMMAND",
		VAGUE_COMMAND,
		"(?i:\\bsee (?:the )?(?:details?|report|notes|thread|above|below|plan|doc)\\b)|(?i:\\b(?:details|report|notes) file\\b)|(?i:\\bin the (?:report|thread|chat|details)\\b)|(?i:\\bas (?:discussed|agreed|above|before|mentioned|usual)\\b)|(?i:\\b(?:the usual place|the right place|where needed)\\b)|(?i:(?:^|[^\\w./-])(?:tbd|todo|fixme|etc\\.?|somewhere|something)(?:$|[^\\w./-]|\\.(?:$|\\s)))|\\.\\.\\.|…",
	],
	[
		"WHERE_NOT",
		WHERE_NOT,
		"^\\s*(?i:it|there|here|the app|the console|the site|the file|online|bb)\\s*$|(?i:\\bsee (?:the )?(?:details?|report|notes|thread|above|below|plan|doc)\\b)|(?i:\\b(?:details|report|notes) file\\b)|(?i:\\bin the (?:report|thread|chat|details)\\b)|(?i:\\bas (?:discussed|agreed|above|before|mentioned|usual)\\b)|(?i:\\b(?:the usual place|the right place|where needed)\\b)|(?i:(?:^|[^\\w./-])(?:tbd|todo|fixme|etc\\.?|somewhere|something)(?:$|[^\\w./-]|\\.(?:$|\\s)))|<[^<>\\r\\n]+>|\\.\\.\\.|…",
	],
])
	if (have !== want) throw new Error(`${name} differs from open-board's string`);

const VAGUE_HINT =
	"Write the actual place, value or command. Never 'see the details', 'in the report', 'as discussed', TBD/TODO, <placeholders>, 'somewhere' or '...'.";

const KINDS = ["decision", "approval", "action", "secret", "question", "review", "blocked", "failed"];
const STEP_KINDS = ["action", "approval", "secret", "review"];
const OTHER_KINDS = KINDS.filter((k) => !STEP_KINDS.includes(k));

// Every kind's steps: structure, line limits and the words rule. steps.ts holds only action,
// approval, secret and review steps to the words rule; the schema holds any step to it, so a
// refusal names the field (steps[0].do) instead of the whole block. The golden test names this.
const stepShape = {
	type: "object",
	additionalProperties: false,
	required: ["do", "where", "check"],
	properties: {
		do: {
			type: "string",
			minLength: 1,
			maxLength: 160,
			pattern: ONE_LINE,
			not: { pattern: VAGUE },
			description: `The action, one short plain line under 160 characters: "Add a TXT record". ${VAGUE_HINT}`,
		},
		where: {
			type: "string",
			minLength: 4,
			maxLength: 300,
			pattern: ONE_LINE,
			not: { pattern: WHERE_NOT },
			description:
				'Where, one line of 4 to 300 characters: a URL, an absolute file path, or App > Screen ("App Store Connect > Users and Access > Integrations"). Never "it", "there", "the app" or "online".',
		},
		values: {
			type: "array",
			// At least one when present, so "has values" is `required` alone (OB allows 64 subschemas).
			minItems: 1,
			maxItems: 12,
			items: {
				type: "object",
				additionalProperties: false,
				required: ["label", "value"],
				properties: {
					label: {
						type: "string",
						minLength: 1,
						maxLength: 120,
						not: { pattern: VAGUE },
						description: `What the value is: "Record name". ${VAGUE_HINT}`,
					},
					value: {
						type: "string",
						minLength: 1,
						maxLength: 2000,
						not: { pattern: VAGUE },
						description: `The exact value to type or pick, shown with a copy button. Never a secret value. ${VAGUE_HINT}`,
					},
				},
			},
		},
		command: {
			type: "string",
			minLength: 1,
			maxLength: 4000,
			not: { pattern: VAGUE_COMMAND },
			description: `An exact shell command, shown with a copy button. ${VAGUE_HINT}`,
		},
		check: {
			type: "string",
			maxLength: 160,
			pattern: ONE_LINE,
			minLength: 8,
			not: { pattern: VAGUE },
			description: `How the user can tell it worked, one plain line of 8 to 160 characters: "The record shows in the list". ${VAGUE_HINT}`,
		},
	},
};

// What stepProblems adds for action, approval, secret and review: steps at all, and one concrete.
const stepRules = {
	type: "array",
	minItems: 1,
	not: {
		items: {
			not: {
				anyOf: [{ required: ["command"] }, { required: ["values"] }, { properties: { where: { pattern: LINK } } }],
			},
		},
	},
	description:
		"Numbered steps the user follows without opening anything else. At least one step needs an exact value, a command, a URL or a file path.",
};

const evidence = {
	type: "array",
	maxItems: 30,
	items: {
		type: "object",
		additionalProperties: false,
		required: ["label"],
		properties: {
			label: { type: "string", maxLength: 200 },
			detail: { type: "string", maxLength: 400 },
			url: { type: "string", maxLength: 2000 },
			thread: { type: "string", maxLength: 64 },
			path: { type: "string", maxLength: 2000 },
		},
	},
};
const secret = {
	type: "object",
	additionalProperties: false,
	required: ["names"],
	description: "Credential names only, never values. The user adds the values in bb's secret form.",
	properties: {
		names: {
			type: "array",
			minItems: 1,
			maxItems: 30,
			items: {
				type: "string",
				maxLength: 128,
				pattern: SECRET_NAME,
				description: "An env var name, as bb secret request takes it: RECEIPTS_TOKEN.",
			},
		},
		writeEnv: { type: "string", maxLength: 2000 },
		purpose: { type: "string", maxLength: 2000 },
		thread: { type: "string", maxLength: 64, description: "The bb thread that runs bb secret request." },
	},
};

const ask = {
	name: "bb.ask",
	version: 1,
	description:
		"An item held for the user in bb Tasks: the root of a task in inbox/<project>, created held with hold.kind = this block's kind. Markdown after the block holds the details (ids, commands, paths, the long version).",
	schema: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "ask", "why"],
		properties: {
			kind: { enum: KINDS, description: "decision, approval, action, secret, question, review, blocked or failed." },
			ask: {
				type: "string",
				minLength: 1,
				maxLength: 120,
				pattern: ONE_LINE,
				description:
					'The title: one plain line under 120 characters. A question, or an instruction to the user ("Run the payroll check on mbp and paste the output"). Move ids, jargon and commands into the details.',
			},
			why: {
				type: "string",
				maxLength: 480,
				not: { pattern: FIVE_SENTENCES },
				description:
					"At most 4 short sentences under 480 characters of plain English that give the whole context. Move ids, jargon, commands and the long version into the details.",
			},
			options: {
				type: "array",
				maxItems: 8,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["label"],
					properties: {
						label: {
							type: "string",
							minLength: 1,
							maxLength: 90,
							pattern: ONE_LINE,
							description: "One plain line under 90 characters.",
						},
						detail: {
							type: "string",
							maxLength: 200,
							pattern: ONE_LINE_OR_EMPTY,
							description: "One plain line under 200 characters.",
						},
					},
				},
			},
			pick: { type: "integer", minimum: 0, maximum: 7, description: "Your pick: an index into options, from 0." },
			steps: { type: "array", maxItems: 12, items: stepShape },
			needsOutput: { type: "boolean", description: "Done stays locked until the user pastes the output." },
			agentCanRun: {
				type: "boolean",
				description: "An agent could safely do the steps; the card offers 'Ask an agent to do it'.",
			},
			evidence,
			secret,
		},
		// Root-level anyOf and not, without an allOf around them: OB allows 64 subschemas.
		anyOf: [
			{ properties: { kind: { enum: OTHER_KINDS } } },
			{
				required: ["steps"],
				properties: { steps: stepRules },
				description:
					"action, approval, secret and review items need steps: each says where, the exact values or command, and how to check it worked. At least one step carries a value, a command, a URL or a file path. Never 'see the details', 'in the report' or 'as discussed'.",
			},
		],
		not: {
			properties: { kind: { const: "secret" } },
			not: { required: ["secret"] },
			description: "secret items need secret.names: the credential names to request, never values.",
		},
	},
};

const loose = (max) => ({ type: "string", maxLength: max });
const legacy = {
	name: "bb.legacy-ask",
	version: 1,
	description:
		"An inbox item imported from the old bb Tasks store as it was filed. Only the migration writes it; the inbox/ rule refuses it for new items.",
	schema: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "ask", "why"],
		properties: {
			kind: { enum: KINDS },
			ask: { type: "string", minLength: 1, maxLength: 4000 },
			why: loose(4000),
			options: {
				type: "array",
				maxItems: 32,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["label"],
					properties: { label: { type: "string", minLength: 1, maxLength: 400 }, detail: loose(1000) },
				},
			},
			pick: { type: "integer", minimum: 0, maximum: 31 },
			steps: {
				type: "array",
				maxItems: 12,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["do", "where", "check"],
					properties: {
						do: loose(500),
						where: loose(2000),
						values: {
							type: "array",
							maxItems: 12,
							items: {
								type: "object",
								additionalProperties: false,
								required: ["label", "value"],
								properties: { label: loose(120), value: loose(2000) },
							},
						},
						command: loose(4000),
						check: loose(500),
					},
				},
			},
			needsOutput: { type: "boolean" },
			agentCanRun: { type: "boolean" },
			evidence: { ...evidence, maxItems: 60 },
			secret: {
				type: "object",
				additionalProperties: false,
				required: ["names"],
				properties: {
					names: { type: "array", maxItems: 30, items: loose(128) },
					writeEnv: loose(2000),
					purpose: loose(2000),
					thread: loose(64),
				},
			},
			source: { enum: ["tool", "cli", "native", "auto"] },
		},
	},
};

const answer = {
	name: "bb.answer",
	version: 1,
	description:
		"What the user did, on their reply in an item's or a task's thread. The reply's words say it for people; this block says which button they pressed. The bb Tasks notifier acts on it: unblock (answers) or cancel (dismiss, cancel), then wakes the owner.",
	schema: {
		type: "object",
		additionalProperties: false,
		required: ["action"],
		properties: {
			action: {
				enum: [
					"pick",
					"text",
					"approve",
					"deny",
					"done",
					"looks_good",
					"retry",
					"agent",
					"secret_added",
					"dismiss",
					"cancel",
				],
				description: "dismiss calls off an item, cancel a work task. Anything else answers an item or a held task.",
			},
			option: { type: "integer", minimum: 0, maximum: 31 },
			tookPick: { type: "boolean" },
		},
	},
};

for (const s of [ask, legacy, answer])
	writeFileSync(join(here, `${s.name}@${s.version}.json`), `${JSON.stringify(s, null, "\t")}\n`);
console.log("wrote", [ask, legacy, answer].map((s) => `${s.name}@${s.version}`).join(", "));
