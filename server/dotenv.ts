// A dotenv file, merged line by line: the declared names' lines are replaced in place, missing
// ones appended, every other line kept byte for byte with its own line ending. An appended line
// takes the file's ending (its last line's). Values are encoded by shared/dotenv-encode.ts, so
// node dotenv with dotenv-expand, python-dotenv and bash read back exactly what was typed.
// Errors are fixed sentences: they name variables, never values.

import { type EncodeProblem, encodeProblem, encodeProblemText, encodeValue, LINE_BREAKS } from "../shared/dotenv-encode";

export class DotenvError extends Error {
	constructor(
		readonly code: "duplicate" | "multiline" | "unclear" | "bad_value",
		message: string,
	) {
		super(message);
		this.name = "DotenvError";
	}
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Any assignment, whatever follows the =, including characters `.` wouldn't match. */
const ANY_ASSIGNMENT = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*([\s\S]*)$/u;
/** Splits a line where some reader may see a line break: \r alone, \v, \f, U+2028 and kin. */
const SEGMENTS = new RegExp(LINE_BREAKS.source, "g");

function checkName(name: string) {
	if (!NAME.test(name)) throw new DotenvError("bad_value", "A name isn't an env var name.");
}
/**
 * Fail-safe: anything that might set `name` for some reader, anywhere in the file, values
 * included. The name not glued to a longer name, then spaces and = or :. It catches `X=1 A=old`,
 * `X=1; A=old`, `declare A=old`, `export A=`, quoted keys and lines split at odd separators;
 * it also catches a value that merely holds `A=`, which only ever refuses.
 */
const mentions = (name: string) => new RegExp(`(?:^|[^A-Za-z0-9_])${name}['"]?\\s*[=:]`, "gu");
/** The line bb Tasks can replace: one segment, NAME= and the rest. */
const replaceable = (name: string) => new RegExp(`^(\\s*(?:export\\s+)?${name}\\s*=\\s*)([\\s\\S]*)$`, "u");

/** The parts of a line some reader may read as separate lines. */
const segments = (text: string) => text.split(SEGMENTS);
/** How many places in `text` might set `name`. */
const mentionCount = (text: string, name: string) => [...text.matchAll(mentions(name))].length;

/** The file as lines, each with its own terminator ("\r\n", "\n", or "" for an unterminated last line). */
function split(content: string): { text: string; end: string }[] {
	const out: { text: string; end: string }[] = [];
	for (const m of content.matchAll(/([^\n]*?)(\r\n|\n|$)/g)) {
		if (m[0] === "" && m.index === content.length) break;
		out.push({ text: m[1]!, end: m[2]! });
	}
	return out;
}

function closes(value: string, quote: "'" | '"'): boolean {
	let escaped = false;
	for (let i = 1; i < value.length; i++) {
		const c = value[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === '"' && c === "\\") {
			escaped = true;
			continue;
		}
		if (c === quote) return true;
	}
	return false;
}

/** A quoted value that runs over several lines can't be merged line by line. */
function assertSingleLine(lines: { text: string }[]) {
	for (const { text } of lines)
		for (const part of segments(text)) {
			const value = ANY_ASSIGNMENT.exec(part)?.[1] ?? "";
			const q = value[0];
			if ((q === "'" || q === '"') && !closes(value, q))
				throw new DotenvError("multiline", "The env file has a value over several lines, which can't be merged safely.");
		}
}

/**
 * The declared names the file may set already. Reads names only, and errs toward "set": any
 * place `NAME=` or `NAME:` appears with no letter, digit or _ glued before the name counts,
 * values and comments included.
 */
export function assigned(content: string, names: readonly string[]): string[] {
	return names.filter((name) => {
		checkName(name);
		return mentionCount(content, name) > 0;
	});
}

/** 16 KB per value. */
export const MAX_VALUE = 16 * 1024;

/** Why a value can't go in, or null. The type and length checks come before the encoding rules. */
export function valueProblem(value: unknown): EncodeProblem | "type" | "too_long" | null {
	if (typeof value !== "string") return "type";
	if (value.length > MAX_VALUE) return "too_long";
	return encodeProblem(value);
}

/** What to say about a refused value, naming the field only. */
export function valueProblemText(name: string, problem: NonNullable<ReturnType<typeof valueProblem>>): string {
	if (problem === "type") return `Fill in ${name}.`;
	if (problem === "too_long") return `${name} is longer than an env value bb Tasks writes (16 KB).`;
	return encodeProblemText(name, problem);
}

function trailingComment(rest: string): string {
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < rest.length; i++) {
		const c = rest[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (c === "\\" && quote === '"') {
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = quote === c ? null : (quote ?? c);
			continue;
		}
		if (c !== "#" || quote !== null || i === 0) continue;
		if (!/\s/u.test(rest[i - 1] ?? "")) continue;
		let start = i;
		while (start > 0 && /\s/u.test(rest[start - 1] ?? "")) start--;
		return rest.slice(start);
	}
	return "";
}

/**
 * The file with `values` in it. Refuses a file where a declared name has two lines, where any
 * quoted value spans lines, and any value encodeProblem refuses. `replaced` lists the names
 * that had a line already.
 */
export function reconcile(
	content: string,
	values: Readonly<Record<string, string>>,
): { content: string; replaced: string[]; added: string[] } {
	const names = Object.keys(values);
	const lines = split(content);
	assertSingleLine(lines);
	for (const name of names) {
		checkName(name);
		// Replace only the plain case: one line that is exactly NAME=value, and no other mention of
		// NAME= anywhere in the file. Anything else refuses, never appends a second assignment.
		const plain = lines.filter((line) => segments(line.text).length === 1 && replaceable(name).test(line.text));
		if (plain.length > 1) throw new DotenvError("duplicate", `The env file sets ${name} more than once.`);
		const count = mentionCount(content, name);
		if (count > 0 && (plain.length !== 1 || mentionCount(plain[0]!.text, name) !== count || count !== 1))
			throw new DotenvError(
				"unclear",
				`The env file mentions ${name} somewhere other than one plain ${name}=value line, so bb Tasks can't replace it safely. Fix the file, or use bb's form in the thread.`,
			);
		const problem = valueProblem(values[name]);
		if (problem) throw new DotenvError("bad_value", valueProblemText(name, problem));
	}
	const missing = new Set(names);
	const replaced: string[] = [];
	const next = lines.map((line) => {
		for (const name of names) {
			const m = replaceable(name).exec(line.text);
			if (!m) continue;
			missing.delete(name);
			replaced.push(name);
			return { text: `${m[1]}${encodeValue(values[name]!)}${trailingComment(m[2] ?? "")}`, end: line.end };
		}
		return line;
	});
	const added = names.filter((n) => missing.has(n));
	if (added.length) {
		const ending = [...lines].reverse().find((l) => l.end)?.end ?? "\n";
		const last = next.at(-1);
		if (last && !last.end) next[next.length - 1] = { ...last, end: ending };
		for (const name of added) next.push({ text: `${name}=${encodeValue(values[name]!)}`, end: ending });
	}
	return { content: next.map((l) => l.text + l.end).join(""), replaced, added };
}
