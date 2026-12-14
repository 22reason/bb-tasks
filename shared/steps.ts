import { z } from "zod";

/**
 * What the user does for an inbox item, as numbered steps. Each step names the
 * place, the exact values or command, and how to check it worked.
 */
export const stepValueSchema = z.object({
	/** What the value is: "Record name", "API key name". */
	label: z.string().trim().min(1).max(120),
	/** The exact value to paste or pick. Never a secret value. */
	value: z.string().trim().min(1).max(2000),
});
export const stepSchema = z.object({
	/** The action, imperative: "Add a TXT record". */
	do: z.string().trim().min(1).max(500),
	/** Where: a URL, an absolute file path, or a named app/console location ("Cloudflare > example.com > DNS"). */
	where: z.string().trim().min(1).max(2000),
	/** Exact values the user enters or picks. */
	values: z.array(stepValueSchema).max(12).optional(),
	/** An exact shell command to run, if the step is a command. */
	command: z.string().trim().min(1).max(4000).optional(),
	/** How the user can tell it worked. */
	check: z.string().trim().min(1).max(500),
});
export type Step = z.infer<typeof stepSchema>;
export const stepsSchema = z.array(stepSchema).max(12);

/** The tool input form of a step: same shape, the published limits and a description per field. */
export const stepInputSchema = z
	.object({
		do: z
			.string()
			.trim()
			.min(1)
			.max(160, "do must be one short line, at most 160 characters")
			.describe('The action, one short plain line: "Add a TXT record".'),
		where: z
			.string()
			.trim()
			.min(4, "where must name a place: a URL, an absolute file path, or App > Screen")
			.max(300, "where must be one line, at most 300 characters")
			.describe('Where to do it: a URL, an absolute file path, or "App > Screen" ("Cloudflare > example.com > DNS").'),
		values: z
			.array(
				z
					.object({
						label: z.string().trim().min(1).max(120).describe('What the value is: "Name".'),
						value: z
							.string()
							.trim()
							.min(1)
							.max(2000)
							.describe("The exact value to type or pick. Shown with a copy button. Never a secret value."),
					})
					.strict(),
			)
			.max(12)
			.optional()
			.describe("Exact values the user enters, each shown with a copy button."),
		command: z
			.string()
			.trim()
			.min(1)
			.max(4000)
			.optional()
			.describe("An exact shell command to run, shown with a copy button."),
		check: z
			.string()
			.trim()
			.min(8, "check must say what the user sees when it worked, at least 8 characters")
			.max(160, "check must be one short line, at most 160 characters")
			.describe('How the user can tell it worked: "The record shows in the list".'),
	})
	.strict();
export const stepsInputSchema = z
	.array(stepInputSchema)
	.max(12)
	.describe(
		"Numbered steps the user follows. Required for action, approval, secret and review items. Each step says where, the exact values or command, and how to check it worked. Never 'see the details file', 'in the report' or 'as discussed'.",
	);

/** Kinds where the user does something by hand, so steps are required. */
export const STEP_KINDS = ["action", "approval", "secret", "review"] as const;
export function needsSteps(kind: string) {
	return (STEP_KINDS as readonly string[]).includes(kind);
}

const PASTE = /\b(paste|pasted|pasting)\b|\bcopy (the|its|this) output\b/i;
/**
 * Whether the user must send text back with Done: the filer set needsOutput,
 * or a step's check asks for pasted output.
 */
export function outputNeeded(item: {
	needsOutput?: boolean;
	steps: readonly Pick<Step, "check">[];
}) {
	return !!item.needsOutput || item.steps.some((step) => PASTE.test(step.check));
}

const VAGUE: [pattern: RegExp, why: string, proseOnly?: boolean][] = [
	[/\bsee (the )?(details?|report|notes|thread|above|below|plan|doc)\b/i, "points elsewhere"],
	[/\b(details|report|notes) file\b/i, "points to a file instead of saying it"],
	[/\bin the (report|thread|chat|details)\b/i, "points elsewhere"],
	[/\bas (discussed|agreed|above|before|mentioned|usual)\b/i, "relies on context the user may not have"],
	[/(?<![\w./-])(tbd|todo|fixme|etc\.?)(?![\w./-])/i, "is unfinished"],
	[/<[^<>\r\n]+>/, "is unfinished", true],
	[/\b(somewhere|something|the usual place|the right place|where needed)\b/i, "is not concrete"],
	[/\.\.\.|…/, "is cut short"],
];
const URL = /\bhttps?:\/\/\S+/i;
const PATH = /(^|\s)(~|\/)[\w.@-]+\/\S*/;
const LINKS = new RegExp(`${URL.source}|${PATH.source}`, "gi");

export function isLink(text: string) {
	return URL.test(text) || PATH.test(text);
}

/**
 * Problems that make steps unusable, in plain words for the orchestrator.
 * Empty means the steps pass.
 */
export function stepProblems(kind: string, steps: readonly Step[] | undefined): string[] {
	if (!needsSteps(kind)) return [];
	if (!steps || steps.length === 0)
		return [
			`${kind} items need steps: a numbered list where each step says where (URL, console, app or file), the exact values or command, and how to check it worked.`,
		];
	const problems: string[] = [];
	steps.forEach((step, index) => {
		const n = `Step ${index + 1}`;
		const fields: [string, string][] = [
			["do", step.do],
			["where", step.where],
			["check", step.check],
			...(step.values ?? []).map((v): [string, string] => ["values", `${v.label} ${v.value}`]),
			...(step.command ? [["command", step.command] as [string, string]] : []),
		];
		for (const [field, text] of fields) {
			const withoutLinks = text.replace(LINKS, " ");
			for (const [pattern, why, proseOnly] of VAGUE) {
				if (proseOnly && field === "command") continue;
				const match = withoutLinks.match(pattern);
				if (match) {
					problems.push(`${n} ${field} ${why} ("${match[0]}"). Write the actual place, value or command.`);
					break;
				}
			}
		}
		const where = step.where.trim();
		if (where.length < 4 || /^(it|there|here|the app|the console|the site|the file|online|bb)$/i.test(where))
			problems.push(`${n} where is not a place. Give a URL, an absolute file path, or the app and screen ("App Store Connect > Users and Access > Integrations").`);
		if (step.check.trim().length < 8)
			problems.push(`${n} check is too short. Say what the user sees when it worked.`);
	});
	const concrete = steps.some(
		(step) => (step.values?.length ?? 0) > 0 || !!step.command || isLink(step.where),
	);
	if (!concrete)
		problems.push("No step has an exact value, a command, a URL or a file path. Add the values to enter, the command to run, or the link to open.");
	return problems;
}

// ---- Plain-language limits -------------------------------------------------

export const LIMITS = {
	ask: 120,
	bodySentences: 4,
	bodyChars: 480,
	stepLine: 160,
	whereChars: 300,
	optionLabel: 90,
	optionDetail: 200,
	details: 20000,
} as const;

function sentences(text: string) {
	return text
		.replace(/\s+/g, " ")
		.trim()
		.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
		.filter((s) => s.trim().length > 0);
}
const oneLine = (text: string) => !/\n/.test(text.trim());

/** Limit problems for the plain parts of an item. Empty means it passes. */
export function plainProblems(input: {
	ask?: string;
	why?: string;
	options?: readonly { label: string; detail?: string | null }[];
	steps?: readonly Step[];
}): string[] {
	const problems: string[] = [];
	const move = "Move ids, jargon, commands and the long version into details.";
	if (input.ask !== undefined) {
		if (input.ask.length > LIMITS.ask)
			problems.push(`The title is ${input.ask.length} characters; keep it under ${LIMITS.ask}, one plain question or instruction. ${move}`);
		if (!oneLine(input.ask)) problems.push("The title must be one line.");
	}
	if (input.why !== undefined) {
		const count = sentences(input.why).length;
		if (count > LIMITS.bodySentences || input.why.length > LIMITS.bodyChars)
			problems.push(
				`The body has ${count} sentences and ${input.why.length} characters; keep it to ${LIMITS.bodySentences} short sentences (under ${LIMITS.bodyChars} characters) of plain English that give the whole context. ${move}`,
			);
	}
	input.options?.forEach((option, index) => {
		const n = `Option ${index + 1}`;
		if (option.label.length > LIMITS.optionLabel || !oneLine(option.label))
			problems.push(`${n} label must be one plain line under ${LIMITS.optionLabel} characters. ${move}`);
		if (option.detail && (option.detail.length > LIMITS.optionDetail || !oneLine(option.detail)))
			problems.push(`${n} detail must be one plain line under ${LIMITS.optionDetail} characters. ${move}`);
	});
	input.steps?.forEach((step, index) => {
		const n = `Step ${index + 1}`;
		for (const [field, text] of [["do", step.do], ["check", step.check]] as const)
			if (text.length > LIMITS.stepLine || !oneLine(text))
				problems.push(`${n} ${field} must be one short plain line under ${LIMITS.stepLine} characters. Put exact values in values, commands in command, and background in details.`);
		if (step.where.length > LIMITS.whereChars || !oneLine(step.where))
			problems.push(`${n} where must be one line: a URL, a file path, or app > screen.`);
	});
	return problems;
}

/**
 * Shows older items within the limits: the body keeps its first sentences and
 * the rest moves to the top of details.
 */
export function splitBody(why: string, details: string | null): { why: string; details: string | null } {
	const all = sentences(why);
	if (all.length <= LIMITS.bodySentences && why.length <= LIMITS.bodyChars)
		return { why, details };
	let body = "";
	let taken = 0;
	for (const sentence of all) {
		if (taken === LIMITS.bodySentences) break;
		const next = body ? `${body} ${sentence}` : sentence;
		if (next.length > LIMITS.bodyChars && taken > 0) break;
		body = next;
		taken++;
	}
	if (body.length > LIMITS.bodyChars) {
		// One very long sentence: show its start, keep the full text in details.
		const cut = body.slice(0, LIMITS.bodyChars);
		body = `${cut.slice(0, Math.max(cut.lastIndexOf(" "), LIMITS.bodyChars - 40))}…`;
		return { why: body, details: [why.trim(), details].filter(Boolean).join("\n\n") };
	}
	// Keep the original paragraphs for the moved part.
	const restStart = indexAfterSentences(why, taken);
	const rest = why.slice(restStart).trim();
	return { why: body, details: [rest, details].filter(Boolean).join("\n\n") || null };
}
function indexAfterSentences(text: string, count: number) {
	const re = /[.!?](?=\s+[A-Z0-9"'(])/g;
	let seen = 0;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text))) {
		seen++;
		if (seen === count) return match.index + 1;
	}
	return text.length;
}
