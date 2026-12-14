// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { renderMarkdownForReal } from "../../app/test-markdown";
import { Prose } from "./parts";

beforeAll(renderMarkdownForReal);
afterEach(cleanup);

const prose = (content: string) =>
	render(<Prose content={content} />).container.querySelector(".obt-md")!;

describe("Prose over rendered Markdown", () => {
	it("shows a bare path as code, spaces and all", () => {
		const md = prose(
			"Source: /Users/ada/notes/Case studies/Northwind.md and notes.",
		);
		expect(md.querySelector("code")?.textContent).toBe(
			"/Users/ada/notes/Case studies/Northwind.md",
		);
		expect(md.textContent).not.toContain("`");
	});

	it("leaves a link to a path a link", () => {
		const md = prose("[/a/b.md](/a/b.md) and [see /tmp/r.md](https://x.dev/r)");
		const links = [...md.querySelectorAll("a")];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/a/b.md",
			"https://x.dev/r",
		]);
		expect(links.map((a) => a.textContent)).toEqual([
			"/a/b.md",
			"see /tmp/r.md",
		]);
		expect(md.querySelector("code")).toBeNull();
		expect(md.textContent).not.toContain("](");
	});

	it("keeps emphasis around a path", () => {
		const md = prose("**/Users/k/notes.md** and _~/notes/today.md_");
		expect(md.querySelector("strong > code")?.textContent).toBe(
			"/Users/k/notes.md",
		);
		expect(md.querySelector("em > code")?.textContent).toBe("~/notes/today.md");
		expect(md.textContent).not.toContain("*");
	});

	it("leaves code spans and blocks as written", () => {
		const md = prose(
			"Run `cat /etc/hosts`.\n\n```\nls /tmp/x\n```\n\n~~~\nls /tmp/y\n~~~",
		);
		expect([...md.querySelectorAll("code")].map((c) => c.textContent)).toEqual([
			"cat /etc/hosts",
			"ls /tmp/x\n",
			"ls /tmp/y\n",
		]);
		expect(md.textContent).not.toContain("`");
	});

	it("leaves images and inline HTML alone", () => {
		const md = prose('![shot](/tmp/shot.png) <img src="/a/b.png" alt="b">');
		expect(
			[...md.querySelectorAll("img")].map((img) => img.getAttribute("src")),
		).toEqual(["/tmp/shot.png", "/a/b.png"]);
	});
});
