// bb.ask@1 says in JSON Schema what shared/steps.ts says in code. Both must give the same
// verdict on a generated corpus and on fixtures for every kind. OB runs `pattern` with RE2 (no
// lookbehind), so the schema can't strip URLs and paths before it looks for vague words the way
// steps.ts does. The differences that follow are the allowed set, each with a test below:
//
//   IN_LINK: "<...>", "..." or "…" inside a URL or path token, or a single vague word (todo,
//     tbd, fixme, etc, somewhere, something) inside one where its neighbors aren't [\w./-]
//     ("?q=todo"). The schema refuses; steps.ts accepts.
//   SPLIT_VALUE: a vague phrase split across a value's label and value ("see the" + "details").
//     steps.ts joins them and refuses; the schema checks each and accepts.
//   ANY_KIND: steps on decision, question, blocked and failed items. steps.ts holds only
//     action, approval, secret and review steps to the words and place rules; the schema holds
//     every step to them, so OB's refusal names the field (steps[0].do), not the whole block.
//   EMPTY_VALUES: `values: []` in a raw block. The schema refuses (values, when present, has
//     at least one); steps.ts accepts. askBlock never writes it.
//   TRIM: a field padded with spaces ("  ab  " as where, "   " as a value). steps.ts trims
//     before it counts; minLength counts the spaces, so the schema accepts. OB's pattern budget
//     (16 programs, 15 used) leaves no room for a non-blank pattern.
//   WORD_STOP: tbd, todo, fixme or etc right before a full stop that ends a sentence ("Fix the
//     TODO."). OB's WORDS lets a full stop count as the word's end; steps.ts's lookahead doesn't.
//     The schema refuses; steps.ts accepts.
//   WORD_DOT: somewhere or something before a dot inside a token ("something.md"). steps.ts's
//     \b sees a word; OB's WORDS counts a dot only at the end or before a space. The schema
//     accepts; steps.ts refuses.
//   SECRET_NAME: a secret name that isn't an env var name ("my token"). steps.ts never looked
//     at names; the schema refuses them, since agents write secret items to OB directly.
//   LINK_CASE: a link with an upper-case scheme ("HTTPS://") as a step's only concrete part.
//     steps.ts matches links in any case; OB's LINK is lower case. The schema refuses.
//
// A difference counts as named only when it is the only cause: with the fields that carry it
// swapped for good values, both checks accept (see onlyCause).
//
// Patterns run with re2js, as OB runs them.

import { describe, expect, it } from "vitest";
import askSchema from "../../schemas/bb.ask@1.json";
import { type AskInput, askBlock } from "../../server/board/vocab";
import { check } from "../../server/board/schema-check";
import { needsSteps, plainProblems, type Step, stepInputSchema, stepProblems } from "../../shared/steps";

const KINDS = ["decision", "approval", "action", "secret", "question", "review", "blocked", "failed"] as const;
type Kind = (typeof KINDS)[number];

/** What the old tool input and shared/steps.ts accept. */
function code(input: AskInput): string[] {
	const steps = (input.steps ?? []) as Step[];
	const problems = [
		...plainProblems({ ask: input.ask, why: input.why, options: input.options ?? [], steps }),
		...stepProblems(input.kind, steps),
	];
	if (!input.ask.trim()) problems.push("empty title");
	if ((input.options?.length ?? 0) > 8) problems.push("more than 8 options");
	for (const s of steps) {
		const r = stepInputSchema.safeParse(
			Object.fromEntries(Object.entries(s).filter(([, v]) => v !== null && v !== undefined)),
		);
		if (!r.success) problems.push(`step shape: ${r.error.issues[0]?.message}`);
	}
	if (input.kind === "secret" && !input.secret) problems.push("secret items name the secrets");
	return problems;
}

function schema(input: AskInput): string | null {
	return check(askSchema.schema as Record<string, unknown>, askBlock(input));
}

// steps.ts's own link patterns.
const LINKS = /\bhttps?:\/\/\S+|(^|\s)(~|\/)[\w.@-]+\/\S*/gi;
const mapSteps = (input: AskInput, f: (s: Step) => Step): AskInput => ({
	...input,
	steps: (input.steps as Step[] | undefined)?.map(f),
});
const unlinked = (t: string) => t.replace(LINKS, " ").replace(/\s+/g, " ").trim() || "x";

/** IN_LINK: the schema refuses, steps.ts accepts, and without the links the schema accepts too. */
function inLink(input: AskInput): boolean {
	if (code(input).length || schema(input) === null) return false;
	const stripped = mapSteps(input, (s) => ({
		...s,
		do: unlinked(s.do),
		where: s.where,
		check: unlinked(s.check),
		values: s.values?.map((v) => ({ label: unlinked(v.label), value: unlinked(v.value) })),
		command: s.command ? unlinked(s.command) : s.command,
	}));
	// where keeps its link (it makes the step concrete); test it without the vague part inside.
	const whereFixed = mapSteps(stripped, (s) => ({
		...s,
		where: LINKS.test(s.where) ? "https://example.test/settings" : s.where,
	}));
	LINKS.lastIndex = 0;
	return schema(whereFixed) === null;
}

/** ANY_KIND: a step kind would fail steps.ts on the same steps, for words or place. */
function anyKind(input: AskInput): boolean {
	if (needsSteps(input.kind) || code(input).length || schema(input) === null) return false;
	const asStepKind = stepProblems("action", (input.steps ?? []) as Step[]).filter(
		(p) => !p.startsWith("No step has") && !p.includes("items need steps"),
	);
	return asStepKind.length > 0 || inLink({ ...input, kind: "action", secret: null });
}

// The fields a difference can sit in, with a value both checks accept in that place.
type Field = { value: string; set: (input: AskInput, v: string) => AskInput; good: string };
function fields(input: AskInput): Field[] {
	const out: Field[] = [{ value: input.ask, set: (x, v) => ({ ...x, ask: v }), good: "Add the token" }];
	const steps = (input.steps ?? []) as Step[];
	const setStep = (x: AskInput, i: number, f: (s: Step) => Step): AskInput => ({
		...x,
		steps: (x.steps as Step[]).map((s, j) => (j === i ? f(s) : s)),
	});
	steps.forEach((s, i) => {
		const one = (key: "do" | "where" | "check" | "command", good: string) => {
			const value = s[key];
			if (typeof value === "string")
				out.push({ value, set: (x, v) => setStep(x, i, (t) => ({ ...t, [key]: v })), good });
		};
		one("do", "Open the page");
		one("where", "https://lumen.test/settings");
		one("check", "The page shows the token field");
		one("command", "echo ok");
		s.values?.forEach((val, j) => {
			const setValue = (x: AskInput, f: (v: { label: string; value: string }) => { label: string; value: string }) =>
				setStep(x, i, (t) => ({ ...t, values: t.values!.map((w, k) => (k === j ? f(w) : w)) }));
			out.push({ value: val.label, set: (x, v) => setValue(x, (w) => ({ ...w, label: v })), good: "Name" });
			out.push({ value: val.value, set: (x, v) => setValue(x, (w) => ({ ...w, value: v })), good: "RECEIPTS_TOKEN" });
		});
	});
	return out;
}

/**
 * The difference is this one, and only this one: some field matches `is`, and with every such
 * field swapped for a value both accept, both checks accept. Another cause anywhere else keeps
 * a check refusing, so it can't hide behind a named difference.
 */
function onlyCause(input: AskInput, is: (v: string) => boolean): boolean {
	const hit = fields(input).filter((f) => is(f.value));
	if (!hit.length) return false;
	let fixed = input;
	for (const f of hit) fixed = f.set(fixed, f.good);
	return code(fixed).length === 0 && schema(fixed) === null;
}
const steps_ok = (input: AskInput) => code(input).length === 0;
const schema_ok = (input: AskInput) => schema(input) === null;

/** TRIM: steps.ts refuses a padded or blank field, the schema's minLength counts the spaces. */
function padded(input: AskInput): boolean {
	return !steps_ok(input) && schema_ok(input) && onlyCause(input, (v) => v !== v.trim());
}

/** WORD_STOP: tbd, todo, fixme or etc right before a sentence's full stop. The schema refuses. */
function wordStop(input: AskInput): boolean {
	return steps_ok(input) && !schema_ok(input) && onlyCause(input, (v) => /\b(tbd|todo|fixme|etc)\.(\s|$)/i.test(v));
}

/** WORD_DOT: somewhere or something before a dot inside a token ("something.md"). steps.ts refuses. */
function wordDot(input: AskInput): boolean {
	return !steps_ok(input) && schema_ok(input) && onlyCause(input, (v) => /\b(somewhere|something)\.\S/i.test(v));
}

/** LINK_CASE: an upper-case scheme ("HTTPS://") is a link to steps.ts, not to the schema. */
function linkCase(input: AskInput): boolean {
	return (
		steps_ok(input) &&
		!schema_ok(input) &&
		onlyCause(input, (v) => /\bhttps?:\/\//i.test(v) && !/\bhttps?:\/\//.test(v))
	);
}

/** SPLIT_VALUE: steps.ts refuses only because it joins label and value. */
function splitValue(input: AskInput): boolean {
	if (!code(input).length || schema(input) !== null) return false;
	const apart = mapSteps(input, (s) => ({
		...s,
		values: s.values?.flatMap((v) => [
			{ label: v.label, value: "V1" },
			{ label: "L1", value: v.value },
		]),
	}));
	return code(apart).length === 0;
}

const GOOD_STEPS: Step[] = [
	{
		do: "Open the receipts settings page",
		where: "https://lumen.test/settings/receipts",
		check: "The page shows a Receipts token field",
	},
	{
		do: "Add the token name",
		where: "Lumen > Settings > Receipts",
		values: [{ label: "Name", value: "RECEIPTS_TOKEN" }],
		check: "Receipts shows Connected in green",
	},
];

// ---- pools ----------------------------------------------------------------------------------

const ASKS = [
	"Where should receipt photos live?",
	"Approve the DNS change for example.com",
	"x".repeat(121),
	"Two\nlines",
	"   ",
	"Short?",
];
const sentence = (i: number) => `Sentence ${i} says a thing.`;
const WHYS = [
	"",
	sentence(1),
	[1, 2, 3, 4].map(sentence).join(" "),
	[1, 2, 3, 4, 5].map(sentence).join(" "),
	[1, 2, 3, 4, 5, 6].map(sentence).join(" "),
	`${"A long body. ".repeat(10)}${"y".repeat(400)}`,
	"We ship v1.2 today. It fixes uploads. Users asked twice. Then it ships. Nothing else changes.",
	"Use the R2 bucket. It is e.g. cheap. It is near. It works. It is done.",
	"We ship today. It fixes v1.2 uploads. Users asked twice. Then it ships. Nothing else changes.",
	"One line\nand another. Two sentences.",
	"Wait! Really? Yes. Fine. Done.",
	'(Quoted) start. 2 more. "Third" here. Fourth.',
];
const OPTIONS: AskInput["options"][] = [
	[],
	[
		{ label: "Keep photos on the phone", detail: null },
		{ label: "Upload photos to R2", detail: "Costs a cent a month" },
	],
	[{ label: "z".repeat(91), detail: null }],
	[{ label: "Line one\nline two", detail: null }],
	[{ label: "Fine", detail: "d".repeat(201) }],
	Array.from({ length: 9 }, (_, i) => ({ label: `Option ${i}`, detail: null })),
];
const step = (over: Partial<Step>): Step => ({ ...GOOD_STEPS[1]!, ...over });
const STEPS: Step[][] = [
	[],
	GOOD_STEPS,
	[GOOD_STEPS[0]!],
	[step({ do: "See the details file for what to do" })],
	[step({ check: "TBD once the page loads" })],
	[step({ where: "<the settings page>" })],
	[step({ values: [{ label: "Name", value: "token..." }] })],
	[step({ where: "https://lumen.test/todo/settings" })],
	[step({ where: "/Users/me/src/todo/notes.md" })],
	[step({ where: "it" })],
	[step({ where: "abc" })],
	[step({ where: "  ab  " })],
	[step({ check: "short" })],
	[step({ do: "d".repeat(161) })],
	[step({ do: "Do this\nthen that" })],
	[{ do: "Click Allow", where: "Lumen > Settings", check: "It says allowed now" }],
	[step({ command: "pnpm run deploy <env>" })],
	[step({ command: "echo something" })],
	[step({ do: "Do it as discussed" })],
	[step({ where: "Somewhere in the console" })],
	[step({ values: [{ label: "Path", value: "/tmp/etc/x" }] })],
	[step({ where: "https://lumen.test/a…b" })],
];

function* corpus(): Generator<AskInput> {
	let n = 0;
	for (const kind of KINDS)
		for (const ask of ASKS)
			for (const why of WHYS)
				for (const options of OPTIONS)
					for (const steps of STEPS) {
						// Every combination of kind and steps, and a rotating slice of the rest.
						n++;
						if (n % 7 !== 0 && !(ask === ASKS[0] && options === OPTIONS[1])) continue;
						yield {
							kind,
							ask,
							why,
							options,
							pick: options?.length ? 0 : null,
							steps,
							secret:
								kind === "secret" && n % 5 !== 0
									? { names: ["API_KEY"], writeEnv: null, purpose: null, thread: null }
									: null,
						};
					}
}

describe("bb.ask@1 and shared/steps.ts", () => {
	it("give the same verdict on the generated corpus, but for the named differences", () => {
		let total = 0;
		let accepted = 0;
		const named = { IN_LINK: 0, SPLIT_VALUE: 0, ANY_KIND: 0, TRIM: 0, WORD_STOP: 0, WORD_DOT: 0, LINK_CASE: 0 };
		const differ: string[] = [];
		for (const input of corpus()) {
			total++;
			const c = code(input);
			const s = schema(input);
			if ((c.length === 0) === (s === null)) {
				if (s === null) accepted++;
				continue;
			}
			if (linkCase(input)) named.LINK_CASE++;
			else if (inLink(input)) named.IN_LINK++;
			else if (anyKind(input)) named.ANY_KIND++;
			else if (splitValue(input)) named.SPLIT_VALUE++;
			else if (padded(input)) named.TRIM++;
			else if (wordStop(input)) named.WORD_STOP++;
			else if (wordDot(input)) named.WORD_DOT++;
			else
				differ.push(
					`${input.kind} ${JSON.stringify(input).slice(0, 400)}\n  code: ${c.join(" | ") || "ok"}\n  schema: ${s ?? "ok"}`,
				);
		}
		expect(differ.slice(0, 5)).toEqual([]);
		expect(total).toBeGreaterThan(5000);
		expect(accepted).toBeGreaterThan(200);
		expect(named.IN_LINK).toBeGreaterThan(0);
		expect(named.ANY_KIND).toBeGreaterThan(0);
	});

	it("count sentences the same way, with no exception", () => {
		const base: AskInput = { kind: "question", ask: "Ship it?", why: "", options: [], pick: null };
		for (const why of [
			"We ship today. It fixes uploads. Users asked twice. Then it ships. Nothing else changes.",
			"We ship today. It fixes v1.2 uploads. Users asked twice. Then it ships. Nothing else changes.",
			"Use e.g. the bucket. It is cheap. It is near. It works. It is done.",
			"One. Two. Three. Four.",
			"Wait! Really? Yes. Fine. Done.",
		]) {
			const input = { ...base, why };
			expect(schema(input) === null, why).toBe(code(input).length === 0);
		}
	});

	describe("the named differences", () => {
		const base: AskInput = {
			kind: "action",
			ask: "Add the token",
			why: "Uploads need it.",
			options: [],
			pick: null,
			steps: [{ do: "Open the page", where: "https://lumen.test/settings", check: "The page shows the token field" }],
		};
		const withStep = (over: Partial<Step>) => mapSteps(base, (s) => ({ ...s, ...over }));
		const cases: [string, AskInput][] = [
			["IN_LINK: a placeholder inside a URL", withStep({ where: "https://lumen.test/<id>/settings" })],
			["IN_LINK: an ellipsis inside a URL", withStep({ where: "https://lumen.test/a...b" })],
			["IN_LINK: an ellipsis inside a path", withStep({ where: "/Users/me/src/lumen/a…b.md" })],
			["IN_LINK: a vague word after = in a URL", withStep({ where: "https://lumen.test/search?q=todo" })],
		];
		for (const [name, input] of cases)
			it(name, () => {
				expect(code(input)).toEqual([]);
				expect(schema(input)).not.toBeNull();
				expect(inLink(input)).toBe(true);
			});
		it("IN_LINK: a vague word between path separators reads the same in both", () => {
			for (const where of ["https://lumen.test/todo/settings", "/Users/me/something/notes.md"]) {
				const input = withStep({ where });
				expect(code(input)).toEqual([]);
				expect(schema(input)).toBeNull();
			}
		});
		it("somewhere or something before a full stop is refused by both", () => {
			const input = withStep({ do: "Save the token somewhere." });
			expect(code(input).length).toBeGreaterThan(0);
			expect(schema(input)).not.toBeNull();
		});
		it("SPLIT_VALUE: a phrase split across label and value", () => {
			const input = withStep({ values: [{ label: "Please see the", value: "details" }] });
			expect(code(input).length).toBeGreaterThan(0);
			expect(schema(input)).toBeNull();
			expect(splitValue(input)).toBe(true);
		});
		it("TRIM: a padded field steps.ts trims and the schema counts", () => {
			for (const input of [
				withStep({ where: "  ab  ", command: "echo ok" }),
				withStep({ values: [{ label: "Name", value: "   " }] }),
			]) {
				expect(code(input).length).toBeGreaterThan(0);
				expect(schema(input)).toBeNull();
				expect(padded(input)).toBe(true);
			}
		});
		it("WORD_STOP: a vague word that ends a sentence", () => {
			const input = withStep({ do: "Fix the TODO." });
			expect(code(input)).toEqual([]);
			expect(schema(input)).not.toBeNull();
			expect(wordStop(input)).toBe(true);
			// Not inside a file name or a URL.
			for (const ok of ["Open todo.md in the editor", "Open https://lumen.test/todo.html"])
				expect(schema(withStep({ do: ok })), ok).toBeNull();
		});
		it("WORD_DOT: a vague word before a dot inside a file name", () => {
			const input = withStep({ do: "Open something.md in the editor" });
			expect(code(input).length).toBeGreaterThan(0);
			expect(schema(input)).toBeNull();
			expect(wordDot(input)).toBe(true);
		});
		it("LINK_CASE: an upper-case scheme as the only concrete part", () => {
			const input = withStep({ where: "HTTPS://lumen.test/settings" });
			expect(code(input)).toEqual([]);
			expect(schema(input)).not.toBeNull();
			expect(linkCase(input)).toBe(true);
			expect(inLink(input)).toBe(true); // why linkCase is checked first
		});
		it("SECRET_NAME: names must be env var names", () => {
			const secret = (names: string[]): AskInput => ({
				...base,
				kind: "secret",
				secret: { names, writeEnv: null, purpose: null, thread: null },
			});
			for (const ok of ["RECEIPTS_TOKEN", "_A1", "a"]) expect(schema(secret([ok])), ok).toBeNull();
			for (const bad of ["my token", "2FA_KEY", "TOKEN;rm", "RECEIPTS-TOKEN", "x".repeat(129)]) {
				const input = secret(["OK", bad]);
				expect(code(input), bad).toEqual([]);
				expect(schema(input), bad).toMatch(/secret\.names\[1\]/);
			}
		});
		it("a second cause keeps a named difference from hiding it", () => {
			// Padded where plus "something.md": neither TRIM nor WORD_DOT alone explains steps.ts.
			const both = withStep({ where: "  ab  ", command: "echo ok", do: "Open something.md" });
			expect(code(both).length).toBeGreaterThan(0);
			expect(schema(both)).toBeNull();
			expect(padded(both)).toBe(false);
			expect(wordDot(both)).toBe(false);
			// "Fix the TODO." plus an upper-case link: neither WORD_STOP nor LINK_CASE alone.
			const two = withStep({ do: "Fix the TODO.", where: "HTTPS://lumen.test/settings" });
			expect(wordStop(two)).toBe(false);
			expect(linkCase(two)).toBe(false);
		});
		it("EMPTY_VALUES: values: [] in a raw block", () => {
			const raw = { ...askBlock(base), steps: [{ ...base.steps![0], values: [], command: "echo ok" }] };
			const asCode = withStep({ values: [], command: "echo ok" });
			expect(code(asCode)).toEqual([]);
			expect(check(askSchema.schema as Record<string, unknown>, raw)).not.toBeNull();
			expect(askBlock(asCode).steps).toEqual([
				{
					do: "Open the page",
					where: "https://lumen.test/settings",
					command: "echo ok",
					check: "The page shows the token field",
				},
			]);
		});
	});

	describe("fixtures for every kind", () => {
		const valid = (kind: Kind): AskInput => ({
			kind,
			ask: "Where should receipt photos live?",
			why: "The receipt view stores a photo per receipt. Phone storage is free but photos vanish with the app.",
			options:
				kind === "decision"
					? [
							{ label: "Keep photos on the phone", detail: null },
							{ label: "Upload photos to R2", detail: null },
						]
					: [],
			pick: kind === "decision" ? 1 : null,
			steps: needsSteps(kind) ? GOOD_STEPS : [],
			secret:
				kind === "secret"
					? { names: ["RECEIPTS_TOKEN"], writeEnv: "/Users/me/src/lumen/.env", purpose: "Uploads", thread: "thr_w" }
					: null,
		});
		for (const kind of KINDS) {
			it(`${kind}: valid passes both`, () => {
				expect(code(valid(kind))).toEqual([]);
				expect(schema(valid(kind))).toBeNull();
			});
			it(`${kind}: a vague step is refused${needsSteps(kind) ? " by both" : " by the schema (ANY_KIND)"}`, () => {
				const bad = { ...valid(kind), steps: [step({ do: "See the report for the values" })] };
				expect(code(bad).length > 0).toBe(needsSteps(kind));
				expect(schema(bad)).toMatch(/^steps\[0\]\.do/);
				if (!needsSteps(kind)) expect(anyKind(bad)).toBe(true);
			});
			it(`${kind}: a two-line title is refused by both`, () => {
				const bad = { ...valid(kind), ask: "Where should\nphotos live?" };
				expect(code(bad).length).toBeGreaterThan(0);
				expect(schema(bad)).not.toBeNull();
			});
		}
		it("steps are required for action, approval, secret and review", () => {
			for (const kind of KINDS) {
				const none = { ...valid(kind), steps: [] };
				expect(code(none).length > 0).toBe(needsSteps(kind));
				expect(schema(none) !== null).toBe(needsSteps(kind));
			}
		});
		it("a secret item without names is refused by both", () => {
			const bad = { ...valid("secret"), secret: null };
			expect(code(bad).length).toBeGreaterThan(0);
			expect(schema(bad)).not.toBeNull();
		});
	});
});
