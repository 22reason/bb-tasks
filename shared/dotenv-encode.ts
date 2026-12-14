// How a secret value goes into one dotenv line so that node dotenv with dotenv-expand (Vite,
// Next.js), python-dotenv and bash `set -a; . file` all read back exactly what the user typed.
// tests/unit/dotenv-readers.test.ts checks every rule here against those readers.
//
//   single quotes  'value'  for a value without ', without \\ and not ending in \.
//                  bash reads it literally; python-dotenv decodes \\ and \' inside single quotes,
//                  so those can't appear; a trailing \ would escape the closing quote.
//   double quotes  "value"  for a value with ' but without ", \, $ or `.
//                  bash expands $ and ` there, python-dotenv decodes \ escapes.
//   refused        everything else, and any value with $ followed by a letter, digit, _ or {:
//                  dotenv-expand expands $NAME even inside single quotes, python-dotenv ${NAME};
//                  any \$: dotenv-expand drops the backslash. Line breaks, any other line or
//                  record separator (\v \f \x1c-\x1f \x85 U+2028 U+2029) and NUL: some reader
//                  splits lines there, and the merge treats them as line breaks too.
//
// The card runs the same check before Save, so a refused value never spends the input.

export type EncodeProblem = "empty" | "multiline" | "nul" | "dollar" | "quotes";

/** Characters some reader, or the merge, may treat as the end of a line. */
export const LINE_BREAKS = /[\n\r\v\f\x1c-\x1f\x85\u2028\u2029]/;

/** Why a value can't be written as typed, or null when it can. */
export function encodeProblem(value: string): EncodeProblem | null {
	if (value.length === 0) return "empty";
	if (LINE_BREAKS.test(value)) return "multiline";
	if (value.includes("\0")) return "nul";
	if (/\$[A-Za-z0-9_{]|\\\$/.test(value)) return "dollar";
	if (singleOk(value) || doubleOk(value)) return null;
	return "quotes";
}

const singleOk = (v: string) => !v.includes("'") && !v.includes("\\\\") && !v.endsWith("\\");
const doubleOk = (v: string) => !/["\\$`]/.test(v);

/** The value as it goes after `NAME=`. Throws on a value encodeProblem refuses; check first. */
export function encodeValue(value: string): string {
	if (encodeProblem(value)) throw new Error("This value can't be written to an env file as typed.");
	return singleOk(value) ? `'${value}'` : `"${value}"`;
}

/** What the card and the server say for a refused value. Names the field, never the value. */
export function encodeProblemText(name: string, problem: EncodeProblem): string {
	switch (problem) {
		case "empty":
			return `Fill in ${name}.`;
		case "multiline":
		case "nul":
			return `${name} has a line break or a NUL, which an env file can't hold. Use bb's form in the thread for it.`;
		case "dollar":
			return `${name} has a $ after a backslash or before a letter, digit, _ or {, which env readers would expand instead of keeping. Use bb's form in the thread for it.`;
		case "quotes":
			return `${name} mixes quotes and backslashes in a way no env file quoting reads back exactly. Use bb's form in the thread for it.`;
	}
}
