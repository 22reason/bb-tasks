import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const out = process.env.SHOTS_DIR ?? "test-results/shots";
mkdirSync(out, { recursive: true });

const surfaces = [
	{ name: "inbox", path: "inbox", ready: "[data-card]" },
	{ name: "answered", path: "answered", ready: "[data-card]" },
	{ name: "home", path: "", ready: ".obt-inbox-row" },
	{ name: "tasks-list", path: "tasks/all", ready: ".obt-task-row" },
	{ name: "tasks-board", path: "tasks/all/board", ready: ".obt-board-card" },
	{ name: "task-page", path: "task/LIN-7", ready: ".obt-timeline" },
	{ name: "board", path: "board/thread/5007", ready: ".obt-board-message" },
	{ name: "setup", path: "setup", ready: "[role=switch]" },
	{ name: "tree", path: "tree", ready: ".obt-tree-row" },
] as const;

for (const theme of ["light", "dark"] as const)
	for (const surface of surfaces)
		test(`${surface.name} ${theme}`, async ({ page }) => {
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(error.message));
			await page.goto(
				`/?path=${encodeURIComponent(surface.path)}&theme=${theme}${surface.name === "inbox" ? "&live=retrying" : ""}`,
			);
			await expect(page.locator(surface.ready).first()).toBeVisible();
			await page.screenshot({
				path: `${out}/${surface.name}-${theme}.png`,
				animations: "disabled",
			});
			expect(errors).toEqual([]);
		});

test("keys overlay", async ({ page }) => {
	await page.goto("/?path=inbox&theme=dark");
	await expect(page.locator("[data-card]").first()).toBeVisible();
	await page.locator("[data-keyroot]").focus();
	await page.keyboard.press("Shift+?");
	await expect(page.getByRole("dialog", { name: "Keys" })).toBeVisible();
	await page.screenshot({ path: `${out}/keys-dark.png` });
});

test("undo bar after a one-key answer", async ({ page }) => {
	await page.goto("/?path=inbox&theme=light");
	await expect(page.locator("[data-card]").first()).toBeVisible();
	await page.locator("[data-keyroot]").focus();
	await page.keyboard.press("p");
	await expect(page.locator(".obt-undo")).toBeVisible();
	await page.screenshot({ path: `${out}/undo-light.png` });
});

test("500 tasks: mount, scroll and j in a real browser", async ({ page }) => {
	await page.goto("/?path=tasks/all&tasks=500&theme=light");
	await page.getByRole("button", { name: "All", exact: true }).click();
	await expect(page.locator('[data-task="LIN-1"]')).toBeVisible();
	// From the harness's render call to the first row on screen.
	const mount = await page.evaluate(() => {
		const mark =
			performance.getEntriesByName("harness:render")[0]?.startTime ?? 0;
		const first = performance
			.getEntriesByType("paint")
			.find((entry) => entry.name === "first-contentful-paint");
		return { firstPaint: first ? first.startTime - mark : null };
	});
	const result = await page.evaluate(async () => {
		const scroller = document.querySelector<HTMLElement>(".obt-task-list")!;
		const longTasks: number[] = [];
		const observer = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) longTasks.push(entry.duration);
		});
		observer.observe({ type: "longtask" });
		// A task boundary: React and Virtuoso finish their work before it runs.
		const settle = () =>
			new Promise<void>((resolve) => {
				const channel = new MessageChannel();
				channel.port1.onmessage = () => resolve();
				channel.port2.postMessage(null);
			});
		const steps: number[] = [];
		const end = scroller.scrollHeight - scroller.clientHeight;
		// Top to bottom in 100 steps of about 5 rows each, as a fast wheel does.
		for (let i = 1; i <= 100; i++) {
			const start = performance.now();
			scroller.scrollTop = (end * i) / 100;
			scroller.dispatchEvent(new Event("scroll"));
			await settle();
			await settle();
			steps.push(performance.now() - start);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
		observer.disconnect();
		const sorted = [...steps].sort((a, b) => a - b);
		return {
			rows: document.querySelectorAll(".obt-task-row").length,
			lastShown: !!document.querySelector('[data-task="LIN-500"]'),
			stepP50: sorted[50]!,
			stepP95: sorted[95]!,
			stepMax: sorted[99]!,
			longTasks: longTasks.length,
			longestTask: Math.max(0, ...longTasks),
		};
	});
	await page.locator("[data-keyroot]").focus();
	await page.evaluate(() => {
		document.querySelector<HTMLElement>(".obt-task-list")!.scrollTop = 0;
	});
	const walkStart = Date.now();
	for (let i = 0; i < 50; i++) await page.keyboard.press("j");
	await expect(
		page.locator(".obt-task-row[aria-current='true']"),
	).toHaveAttribute("data-task", "LIN-51");
	const walk50 = Date.now() - walkStart;
	const report = { ...mount, ...result, walk50 };
	writeFileSync(`${out}/perf.json`, JSON.stringify(report, null, 2));
	console.info(`[browser perf] ${JSON.stringify(report)}`);
	expect(result.lastShown).toBe(true);
	expect(result.rows).toBeLessThan(80);
	// A scroll step fits in a 60 Hz frame and nothing blocks the main thread.
	expect(result.stepP95).toBeLessThan(16);
	expect(result.longTasks).toBe(0);
});
