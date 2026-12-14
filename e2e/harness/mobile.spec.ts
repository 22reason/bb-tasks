import { mkdirSync } from "node:fs";
import { type Page, expect, test } from "@playwright/test";

// Every surface at iPhone widths, light and dark: nothing may be wider than the
// screen or scroll sideways. Screenshots land in $SHOTS_DIR/mobile.
const out = `${process.env.SHOTS_DIR ?? "test-results/shots"}/mobile`;
mkdirSync(out, { recursive: true });

const phones = [
	{ width: 375, height: 812 },
	{ width: 390, height: 844 },
	{ width: 430, height: 932 },
] as const;

const surfaces = [
	{ name: "home", path: "", ready: ".obt-inbox-row" },
	{ name: "inbox", path: "inbox", ready: "[data-card]" },
	{ name: "inbox-decision", path: "inbox/5140", ready: '[data-card="5140"]' },
	{ name: "inbox-action", path: "inbox/5131", ready: '[data-card="5131"]' },
	{
		name: "inbox-long-action",
		path: "inbox/5136",
		ready: '[data-card="5136"]',
	},
	{ name: "inbox-approval", path: "inbox/5133", ready: '[data-card="5133"]' },
	{ name: "inbox-secret", path: "inbox/5134", ready: '[data-card="5134"]' },
	{ name: "inbox-failed", path: "inbox/5132", ready: '[data-card="5132"]' },
	{ name: "inbox-hold", path: "inbox/5009", ready: '[data-card="5009"]' },
	{ name: "answered", path: "answered", ready: "[data-card]" },
	{
		name: "answered-review",
		path: "answered/5121",
		ready: '[data-card="5121"]',
	},
	{ name: "tasks-list", path: "tasks/all", ready: ".obt-task-row" },
	{ name: "tasks-board", path: "tasks/all/board", ready: ".obt-board-card" },
	{ name: "task-bra-2", path: "task/BRA-2", ready: ".obt-timeline" },
	{ name: "task-lin-7", path: "task/LIN-7", ready: ".obt-timeline" },
	{ name: "board", path: "board", ready: ".obt-board-row, .obt-nav-row" },
	{ name: "board-channel", path: "board/tasks/bra", ready: ".obt-board-row" },
	{
		name: "board-thread",
		path: "board/thread/5202",
		ready: ".obt-board-message",
	},
	{ name: "orders", path: "orders", ready: ".obt-orders" },
	{ name: "tree", path: "tree", ready: ".obt-tree-row" },
	{ name: "setup", path: "setup", ready: "[role=switch]" },
	{ name: "sidebar", path: "inbox", ready: ".obt-nav-row", sidebar: true },
] as const;

/** Elements past the screen's edges, and boxes that scroll sideways. */
function overflow(page: Page) {
	return page.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const describe = (element: Element) => {
			const classes = [...element.classList].slice(0, 3).join(".");
			const text = (element.textContent ?? "").trim().slice(0, 40);
			return `${element.tagName.toLowerCase()}${classes ? `.${classes}` : ""} "${text}"`;
		};
		// Text cut on purpose: an ellipsis or a line clamp.
		const clippedText = (element: Element) => {
			for (let node = element.parentElement; node; node = node.parentElement) {
				const style = getComputedStyle(node);
				if (
					style.textOverflow === "ellipsis" ||
					style.webkitLineClamp !== "none"
				)
					return true;
			}
			return false;
		};
		const problems: string[] = [];
		if (document.documentElement.scrollWidth > width)
			problems.push(
				`page scrolls sideways: ${document.documentElement.scrollWidth}px`,
			);
		for (const element of document.body.querySelectorAll("*")) {
			const style = getComputedStyle(element);
			if (style.display === "none" || style.visibility === "hidden") continue;
			const rect = element.getBoundingClientRect();
			if (!rect.width || !rect.height) continue;
			if (
				["auto", "scroll"].includes(style.overflowX) &&
				element.scrollWidth > element.clientWidth + 1
			)
				problems.push(
					`scrolls sideways (${element.scrollWidth} > ${element.clientWidth}): ${describe(element)}`,
				);
			if ((rect.right > width + 1 || rect.left < -1) && !clippedText(element))
				problems.push(
					`past the edge (${Math.round(rect.left)}..${Math.round(rect.right)} of ${width}): ${describe(element)}`,
				);
		}
		return problems;
	});
}

for (const phone of phones)
	test.describe(`${phone.width}px`, () => {
		test.use({
			viewport: phone,
			isMobile: true,
			hasTouch: true,
			deviceScaleFactor: 2,
		});
		for (const theme of ["light", "dark"] as const)
			for (const surface of surfaces)
				test(`${surface.name} ${theme}`, async ({ page }) => {
					const errors: string[] = [];
					page.on("pageerror", (error) => errors.push(error.message));
					const sidebar = "sidebar" in surface ? "&sidebar=1" : "";
					await page.goto(
						`/?path=${encodeURIComponent(surface.path)}&theme=${theme}${sidebar}`,
					);
					await expect(page.locator(surface.ready).first()).toBeVisible();
					await page.screenshot({
						path: `${out}/${surface.name}-${phone.width}-${theme}.png`,
						animations: "disabled",
					});
					expect(await overflow(page)).toEqual([]);
					expect(errors).toEqual([]);
				});
	});

test.describe("task meta on a phone", () => {
	test.use({ viewport: phones[0], isMobile: true, hasTouch: true });
	test("chips wrap whole and OB plumbing stays out of sight", async ({
		page,
	}) => {
		await page.goto("/?path=task%2FBRA-2&theme=light");
		const head = page.locator(".obt-task-head");
		await expect(head).toBeVisible();
		// One line per chip: a chip never breaks between its words.
		const chips = head.locator(".obt-meta > *");
		expect(await chips.count()).toBeGreaterThan(2);
		for (const chip of await chips.all()) {
			const lines = await chip.evaluate((element) => {
				const style = getComputedStyle(element);
				const box =
					element.getBoundingClientRect().height -
					Number.parseFloat(style.paddingTop) -
					Number.parseFloat(style.paddingBottom) -
					Number.parseFloat(style.borderTopWidth) -
					Number.parseFloat(style.borderBottomWidth);
				return box / Number.parseFloat(style.lineHeight);
			});
			expect(lines).toBeLessThan(1.6);
		}
		const plumbing = [
			"OB state",
			"board.task",
			"thread.thr_orchbra001",
			"mig.id",
			"bb.origin",
		];
		for (const text of plumbing)
			await expect(page.getByText(text).first()).toBeHidden();
		await expect(head.getByText("area")).toBeVisible();
		// Details opens to the plumbing, for whoever needs it.
		await head.getByText("Details").click();
		for (const text of plumbing)
			await expect(head.getByText(text).first()).toBeVisible();
		expect(await overflow(page)).toEqual([]);
	});
});
