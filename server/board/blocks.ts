// Where OB finds blocks in a message's text. Copied from findBlocks in @vercel/board 0.53.0
// (src/contract/blocks.ts, Apache-2.0), the version open-board pins, keeping only where each
// block is and the schema its fence names. The plugin can't depend on @vercel/board: its
// optional peers break npm's install. tests/unit/blocks.test.ts checks this copy against
// OB's own on the same texts, so a guard here sees exactly the blocks OB stores.

const OPENING = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const BLOCK_INFO = /^json#(\S*)/;
const QUOTED = /^ {0,3}>[ \t]?/;
const ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: {1,4}|\t|$)/;
const INTERRUPTS = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|<)/;

type Fence = { fence: string; info: string };
type Open = Fence & { start: number; content: number };

/** A block as OB finds it: the id after `json#`, and its span from the opening line to the closing fence. */
export type FoundBlock = { id: string; start: number; end: number };

/** The fence `line` opens, if it opens one. A backtick fence's info string has no backtick in it. */
function opens(line: string): Fence | null {
	const found = OPENING.exec(line);
	return found && !(found[2]![0] === "`" && found[3]!.includes("`"))
		? { fence: found[2]!, info: found[3]!.trim() }
		: null;
}

/** Whether `line` closes `open`: the same character, at least as many, and nothing after but spaces. */
function closes(line: string, open: Fence): boolean {
	const found = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
	return found !== null && found[1]![0] === open.fence[0] && found[1]!.length >= open.fence.length;
}

/**
 * The blocks in `text`, in order: each code fence at the top level whose info string starts
 * `json#`. A fence inside another fence is that fence's text, and one in a quote or a list item
 * is its container's, as OB reads it.
 */
export function findBlocks(text: string): FoundBlock[] {
	const blocks: FoundBlock[] = [];
	let open: Open | null = null;
	let container: "quote" | "item" | null = null;
	let item = 0;
	let nested: Fence | null = null;
	let paragraph = false;
	let at = 0;
	const emit = (to: Open, end: number) => {
		const id = BLOCK_INFO.exec(to.info)?.[1];
		if (id !== undefined) blocks.push({ id, start: to.start, end });
	};
	const plain = (line: string) =>
		line.trim() !== "" && opens(line) === null && !QUOTED.test(line) && !ITEM.test(line) && !INTERRUPTS.test(line);
	const within = (line: string): string | null => {
		const quoted = QUOTED.exec(line);
		if (quoted) {
			if (container !== "quote") nested = null;
			container = "quote";
			return line.slice(quoted[0].length);
		}
		if (container === "item" && (line.trim() === "" || line.length - line.trimStart().length >= item))
			return line.slice(Math.min(item, line.length));
		if (container !== null && paragraph && nested === null && plain(line)) return line;
		const started = ITEM.exec(line);
		nested = null;
		container = started ? "item" : null;
		if (!started) return null;
		item = started[0].length === line.length ? line.length + 1 : started[0].length;
		return line.slice(item);
	};
	while (at <= text.length) {
		const newline = text.indexOf("\n", at);
		const end = newline === -1 ? text.length : newline;
		const line = text.slice(at, end).replace(/\r$/, "");
		if (open) {
			if (closes(line, open)) {
				emit(open, at + line.length);
				open = null;
			}
		} else {
			const inner = within(line);
			if (inner === null) {
				const found = opens(line);
				if (found) open = { ...found, start: at, content: Math.min(text.length, end + 1) };
			} else if (nested) {
				if (closes(inner, nested)) nested = null;
			} else nested = opens(inner);
			paragraph = inner !== null && nested === null && plain(inner);
		}
		if (newline === -1) break;
		at = newline + 1;
	}
	if (open) emit(open, text.length);
	return blocks;
}

/** `text` without the blocks `drop` picks (all of them by default), trimmed. */
export function withoutBlocks(text: string, drop: (id: string) => boolean = () => true): string {
	let out = "";
	let from = 0;
	for (const b of findBlocks(text)) {
		if (!drop(b.id)) continue;
		out += text.slice(from, b.start);
		from = b.end;
	}
	return (out + text.slice(from)).trim();
}
