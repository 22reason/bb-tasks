import { describe, expect, it } from "vitest";
import { assigned, DotenvError, reconcile, valueProblem } from "../../server/dotenv";

// Dummy values only.
describe("dotenv merge", () => {
	it("keeps CRLF endings and a file without a trailing newline", () => {
		expect(reconcile("A=1\r\nB=2\r\n", { C: "x" }).content).toBe("A=1\r\nB=2\r\nC='x'\r\n");
		expect(reconcile("A=1", { C: "x" }).content).toBe("A=1\nC='x'\n");
		expect(reconcile("", { C: "x" }).content).toBe("C='x'\n");
	});

	it("replaces in place, keeping export and a trailing comment", () => {
		const r = reconcile("export C = old # why\nD=1\n", { C: "new" });
		expect(r.content).toBe("export C = 'new' # why\nD=1\n");
		expect(r).toMatchObject({ replaced: ["C"], added: [] });
	});

	it("quotes a value holding ' with double quotes, and refuses one that fits neither", () => {
		expect(reconcile("", { C: "it's" }).content).toBe(`C="it's"\n`);
		expect(() => reconcile("", { C: ` it's "x" ` })).toThrow(DotenvError);
	});

	it("keeps every other line's own ending, and gives a new line the file's", () => {
		expect(reconcile("X=1\nY=2\r\n", { C: "x" }).content).toBe("X=1\nY=2\r\nC='x'\r\n");
		expect(reconcile("X=1\r\nC=old\nY=2\r\n", { C: "x" }).content).toBe("X=1\r\nC='x'\nY=2\r\n");
		expect(reconcile("X=1\r\nY=2", { C: "x" }).content).toBe("X=1\r\nY=2\r\nC='x'\r\n");
		expect(reconcile("X=1\r\n\n\r\n", { C: "x" }).content).toBe("X=1\r\n\n\r\nC='x'\r\n");
	});

	it("refuses multi-line quoted values in the file, without quoting them", () => {
		const content = 'K="dummy-start\nstill-dummy"\n';
		try {
			reconcile(content, { C: "x" });
			throw new Error("expected a refusal");
		} catch (error) {
			expect((error as Error).message).not.toContain("dummy");
		}
	});

	describe("a name set in a line bb Tasks can't classify still counts as set", () => {
		const odd = [
			["a stray \\r", "A=old\rx\n"],
			["\\r before the name", "X=1\rA=old\n"],
			["U+2028", "A=old\u2028x\n"],
			["U+2029 before the name", "X=1\u2029A=old\n"],
			["node dotenv's colon form", "A: old\n"],
			["python-dotenv's quoted key", "'A'=old\n"],
			["a double-quoted key", '"A"=old\n'],
			["after another assignment and a space", "X=1 A=old\n"],
			["after a semicolon", "X=1; A=old\n"],
			["bash declare", "declare A=old\n"],
			["after \\x1f", "\x1fA=old\n"],
			["only inside another value", "C='see A=1'\n"],
			["only in a comment", "# A=old\n"],
		] as const;
		for (const [what, content] of odd)
			it(what, () => {
				expect(assigned(content, ["A"])).toEqual(["A"]);
				// No second A= line, overwrite or not: refused with words that name A only.
				expect(() => reconcile(content, { A: "dummy" })).toThrow(/mentions A .*can't replace it safely/);
				// Other names merge, and the odd line stays byte for byte.
				const merged = reconcile(content, { B: "dummy-b" }).content;
				expect(merged.startsWith(content)).toBe(true);
				expect(merged.slice(content.length)).toBe("B='dummy-b'\n");
			});

		it("a lone \\n inside a quoted value: the name on the next line counts, and the file is refused", () => {
			const content = 'B="start\nA=inside"\n';
			expect(assigned(content, ["A"])).toEqual(["A"]);
			expect(() => reconcile(content, { A: "dummy" })).toThrow(/over several lines/);
			expect(() => reconcile(content, { C: "dummy" })).toThrow(/over several lines/);
		});

		it("export A= is A, and replacing it keeps export", () => {
			expect(assigned("export A=old\n", ["A"])).toEqual(["A"]);
			expect(reconcile("export  A = old\n", { A: "dummy" }).content).toBe("export  A = 'dummy'\n");
		});

		it("two lines that set A, one of them odd, refuse", () => {
			expect(() => reconcile("A=1\nX=2\rA=3\n", { A: "dummy" })).toThrow(/can't replace it safely/);
			expect(() => reconcile("A=1\nA=2\n", { A: "dummy" })).toThrow(/sets A more than once/);
		});

		it("a plain A= line whose value also holds A= refuses", () => {
			expect(() => reconcile("A='see A=1'\n", { A: "dummy" })).toThrow(/can't replace it safely/);
		});

		it("a longer name ending in the name doesn't count", () => {
			expect(assigned("XA=1\nA_B=2\nAA: 3\n", ["A"])).toEqual([]);
			expect(reconcile("XA=1\n", { A: "dummy" }).content).toBe("XA=1\nA='dummy'\n");
		});
	});

	it("finds names only, never a prefix of another name", () => {
		expect(assigned("CA=1\n# C=2\n export C=3\n", ["C", "CA", "CB"])).toEqual(["C", "CA"]);
	});

	it("checks values for one line", () => {
		expect(valueProblem("ok")).toBeNull();
		expect(valueProblem("")).toBe("empty");
		expect(valueProblem("a\nb")).toBe("multiline");
		expect(valueProblem("a\0b")).toBe("nul");
		expect(valueProblem(7)).toBe("type");
		expect(valueProblem("pa$word")).toBe("dollar");
		expect(valueProblem("it's\\")).toBe("quotes");
		expect(valueProblem("a\\$-")).toBe("dollar");
		expect(valueProblem("\\$")).toBe("dollar");
		for (const sep of ["\r", "\v", "\f", "\x1c", "\x1f", "\x85", "\u2028", "\u2029"]) expect(valueProblem(`a${sep}b`)).toBe("multiline");
	});
});
