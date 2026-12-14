// What bb Tasks writes, read back by the readers apps use: node dotenv with dotenv-expand as
// Vite ships it (dotenv 17, dotenv-expand 13) and as Next.js ships it (dotenv 16.3.1,
// dotenv-expand 10), python-dotenv, and bash `set -a; . file`. Every value encodeProblem lets
// through must come back byte for byte, neighbours included; every value it refuses must be
// refused by reconcile with words that don't hold it. Dummy values only.
//
// python-dotenv runs when PYTHON_DOTENV names a python that has it (or python3 has it);
// otherwise those checks are skipped and say so.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assigned, DotenvError, reconcile } from "../../server/dotenv";
import { encodeProblem } from "../../shared/dotenv-encode";

const require = createRequire(import.meta.url);
type Parse = (src: string) => Record<string, string>;
type Expand = (o: Record<string, unknown>) => unknown;
const dotenv17 = require("dotenv") as { parse: Parse };
const expand13 = require("dotenv-expand") as { expand: Expand };
const dotenv16 = require("dotenv16") as { parse: Parse };
const expand10 = require("dotenv-expand10") as { expand: Expand };

const python = (() => {
	for (const bin of [process.env.PYTHON_DOTENV, "python3"].filter(Boolean) as string[])
		if (spawnSync(bin, ["-c", "import dotenv"], { stdio: "ignore" }).status === 0) return bin;
	return null;
})();

const dir = mkdtempSync(join(tmpdir(), "bb-tasks-dotenv-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Read = Record<string, string | undefined>;
const readers: Record<string, (files: string[], contents: string[]) => Read[]> = {
	"vite (dotenv 17 + dotenv-expand 13)": (_, contents) =>
		contents.map((c) => {
			const parsed = dotenv17.parse(c);
			expand13.expand({ parsed, processEnv: {} });
			return parsed;
		}),
	"next (dotenv 16.3.1 + dotenv-expand 10)": (_, contents) =>
		contents.map((c) => {
			const parsed = dotenv16.parse(c);
			expand10.expand({ parsed, ignoreProcessEnv: true });
			return parsed;
		}),
	"bash set -a; .": (files) => {
		const out = execFileSync(
			"/bin/bash",
			[
				"-c",
				'for f in "$@"; do ( set -a; . "$f" 2>/dev/null; printf "%s\\0%s\\0%s\\0%s\\0" "$A" "$B" "$X" "$Y" ); done',
				"bash",
				...files,
			],
			{ env: {}, maxBuffer: 64 * 1024 * 1024 },
		).toString("utf8");
		const parts = out.split("\0");
		return files.map((_, i) => ({ A: parts[i * 4], B: parts[i * 4 + 1], X: parts[i * 4 + 2], Y: parts[i * 4 + 3] }));
	},
	...(python
		? {
				"python-dotenv": (files: string[]) =>
					JSON.parse(
						execFileSync(
							python,
							[
								"-c",
								"import json,sys\nfrom dotenv import dotenv_values\nprint(json.dumps([dotenv_values(f) for f in sys.argv[1:]]))",
								...files,
							],
							{ maxBuffer: 64 * 1024 * 1024 },
						).toString("utf8"),
					) as Read[],
			}
		: {}),
};

/** Characters that mean something to some reader, and a few that mean nothing. */
const ALPHABET = ["\\$", "$-", "${", "'", '"', "\\", "$", "`", "{", "}", "#", " ", "=", "!", "(", ")", ";", "a", "Z", "0", "_", "-", "ü", "\t", "%", "*", "~"];
function fuzz(n: number, seed = 0x9e3779b9): string[] {
	let s = seed >>> 0;
	const next = () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return (s >>> 0) / 2 ** 32;
	};
	return Array.from({ length: n }, () => {
		const len = 1 + Math.floor(next() * 10);
		return Array.from({ length: len }, () => ALPHABET[Math.floor(next() * ALPHABET.length)]).join("");
	});
}

const CURATED = [
	"dummy-plain-Abc123",
	"a\\$-",
	"\\$",
	"x\\$ y",
	"it's",
	"it's\\",
	"dummy\\",
	'"x\'',
	"it's$abc",
	"$(echo dummy)",
	"tick`dummy`",
	"back\\slash",
	"two\\\\x",
	"bs\\n",
	"pa$$w0rd",
	"trail$",
	"${HOME}",
	"$HOME",
	"x #y",
	" lead and trail ",
	"q\"x",
	"\"lead",
	"`lead",
	"#lead",
	"=lead",
	"ü✓ dummy",
	"tab\tx",
	"   ",
];

const NEIGHBOURS = "X=keep-x # note\r\nY='keep y'\n";

describe("lines bb Tasks counts as setting a name do set it for some reader", () => {
	const odd = [
		"A=old\rx\n",
		"X=1\rA=old\n",
		"A: old\n",
		"'A'=old\n",
		'"A"=old\n',
		"X=1\u2029A=old\n",
		"A=old\u2028x\n",
		"X=1 A=old\n",
		"X=1; A=old\n",
		"declare A=old\n",
		"\x1fA=old\n",
	];
	const files = odd.map((c, i) => {
		const f = join(dir, `odd-${i}.env`);
		writeFileSync(f, c);
		return f;
	});
	it("every odd line sets A for at least one reader, and assigned() says so", () => {
		const reads = Object.values(readers).map((read) => read(files, odd));
		const unread = odd.filter((_, i) => !reads.some((r) => typeof r[i]?.A === "string" && r[i]!.A !== ""));
		// No reader here takes these, but some reader might (a line split at U+2029, a quoted
		// key): counting them as set only ever refuses, never appends a second A.
		expect(unread).toEqual(['"A"=old\n', "X=1\u2029A=old\n"]);
		for (const c of odd) expect(assigned(c, ["A"])).toEqual(["A"]);
	});
});

describe("values read back exactly by every reader", () => {
	const values = [...CURATED, ...fuzz(400)];
	const accepted = values.filter((v) => encodeProblem(v) === null);
	const refused = values.filter((v) => encodeProblem(v) !== null);
	const contents = accepted.map((v) => reconcile(NEIGHBOURS, { A: v, B: "dummy-b" }).content);
	const files = contents.map((c, i) => {
		const f = join(dir, `${i}.env`);
		writeFileSync(f, c);
		return f;
	});

	it("covers both quoting forms and refusals", () => {
		expect(contents.some((c) => c.includes("A='"))).toBe(true);
		expect(contents.some((c) => c.includes('A="'))).toBe(true);
		expect(refused.length).toBeGreaterThan(0);
		expect(accepted.length).toBeGreaterThan(100);
	});

	for (const [name, read] of Object.entries(readers))
		it(name, () => {
			const got = read(files, contents);
			const wrong = accepted.filter((v, i) => {
				const r = got[i]!;
				return r.A !== v || r.B !== "dummy-b" || r.X !== "keep-x" || r.Y !== "keep y";
			});
			expect(wrong.map((v) => JSON.stringify(v))).toEqual([]);
		});

	it.skipIf(python !== null)("python-dotenv: skipped, no python with python-dotenv (set PYTHON_DOTENV)", () => {});

	it("refuses the rest with words that name the field, never the value", () => {
		for (const v of refused) {
			let message = "";
			try {
				reconcile(NEIGHBOURS, { A: v });
			} catch (error) {
				expect(error).toBeInstanceOf(DotenvError);
				message = (error as Error).message;
			}
			expect(message).toMatch(/^(Fill in A\.|A (has|mixes) )/);
			if (v.trim().length >= 4) expect(message).not.toContain(v);
		}
	});

	it("refuses the reviewer's three breaking values, and the file they'd have broken stays mergeable", () => {
		for (const v of ["it's\\", "dummy\\", '"x\'']) {
			expect(encodeProblem(v)).toBe("quotes");
			expect(() => reconcile("", { A: v })).toThrow(DotenvError);
		}
		const file = reconcile("C='keep'\n", { A: "it's" }).content;
		expect(file).toBe(`C='keep'\nA="it's"\n`);
		expect(() => reconcile(file, { B: "dummy-b" })).not.toThrow();
	});
});
