// The plugin's copy of OB's block finder against OB's own (@vercel/board in OB_DIR), on texts
// where a looser or stricter reader would disagree. A guard that misses a block OB stores lets
// an answer through around its checks.
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { findBlocks } from "../../server/board/blocks";
import { fencedSchemas, prose } from "../../server/board/vocab";

const OB = resolve(process.env.OB_DIR ?? join(import.meta.dirname, "../../../open-board"));
type ObBlock = { id: string; start: number; end: number };
const obFind = async (): Promise<(text: string) => ObBlock[]> => {
	const url = pathToFileURL(join(OB, "node_modules/@vercel/board/dist/schemas.mjs")).href;
	return ((await import(url)) as { findBlocks: (text: string) => ObBlock[] }).findBlocks;
};

const ANSWER = '{"action":"done"}';
const TEXTS: Record<string, string> = {
	plain: `Done.\n\n\`\`\`json#bb.answer@1\n${ANSWER}\n\`\`\``,
	"trailing info": `\`\`\`json#bb.answer@1 x\n${ANSWER}\n\`\`\``,
	"spaces around info": `\`\`\`   json#bb.answer@1   \n${ANSWER}\n\`\`\``,
	tilde: `~~~json#bb.answer@1\n${ANSWER}\n~~~`,
	"three spaces in": `   \`\`\`json#bb.answer@1\n${ANSWER}\n   \`\`\``,
	"four spaces in": `    \`\`\`json#bb.answer@1\n${ANSWER}\n    \`\`\``,
	quoted: `> \`\`\`json#bb.answer@1\n> ${ANSWER}\n> \`\`\`\n\nafter`,
	"list item": `- \`\`\`json#bb.answer@1\n  ${ANSWER}\n  \`\`\``,
	"inside another fence": `\`\`\`md\n\`\`\`json#bb.answer@1\n${ANSWER}\n\`\`\`\n\`\`\``,
	"longer outer fence": `\`\`\`\`\njson\n\`\`\`json#bb.answer@1\n${ANSWER}\n\`\`\`\n\`\`\`\``,
	unclosed: `words\n\`\`\`json#bb.answer@1\n${ANSWER}`,
	"backtick in info": `\`\`\`json#bb.answer@1\`\n${ANSWER}\n\`\`\``,
	crlf: `Done.\r\n\r\n\`\`\`json#bb.answer@1\r\n${ANSWER}\r\n\`\`\`\r\n`,
	"two blocks": `\`\`\`json#bb.ask@1\n{"kind":"action"}\n\`\`\`\nmiddle\n\`\`\`json#bb.answer@1\n${ANSWER}\n\`\`\``,
	"empty id": "```json#\n{}\n```",
	"no json": "```ts\nconst x = 1\n```",
	"paragraph then fence": `Done\n\`\`\`json#bb.answer@1\n${ANSWER}\n\`\`\``,
};

describe("findBlocks matches OB's", () => {
	it.each(Object.entries(TEXTS))("%s", async (_name, text) => {
		const theirs = (await obFind())(text).map(({ id, start, end }) => ({ id, start, end }));
		expect(findBlocks(text)).toEqual(theirs);
	});

	it("the guard and prose see a fence with a trailing info string", () => {
		expect(fencedSchemas(TEXTS["trailing info"]!)).toEqual(["bb.answer@1"]);
		expect(prose(TEXTS["trailing info"]!)).toBe("");
		expect(prose(TEXTS.quoted!)).toContain("after");
	});
});
