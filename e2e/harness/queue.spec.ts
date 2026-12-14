// bb's queue in a real browser over the harness board: host full and busy turn apart on the task
// page and the tree, the age ticking, and nothing left once bb dispatches. No bb needed.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const out = process.env.SHOTS_DIR ?? "test-results/shots";
mkdirSync(out, { recursive: true });

const dispatch = (page: Page, id: string) =>
	page.evaluate(
		(qid) =>
			(
				window as unknown as {
					harnessQueue: { dispatch(id: string): Promise<void> };
				}
			).harnessQueue.dispatch(qid),
		id,
	);

for (const theme of ["light", "dark"] as const)
	test(`task page queue and history ${theme}`, async ({ page }) => {
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await page.goto(
			`/?path=${encodeURIComponent("task/LIN-7")}&theme=${theme}&queue=1`,
		);
		const section = page.getByRole("region", { name: "Queued in bb" });
		await expect(section).toBeVisible();
		const waits = section.locator("[data-queue]");
		await expect(waits).toHaveCount(2);
		await expect(waits.nth(0)).toHaveAttribute("data-queue", "host_full");
		await expect(waits.nth(0)).toContainText(
			"host main full, 15 of 15 running",
		);
		await expect(waits.nth(1)).toHaveAttribute("data-queue", "busy_turn");
		await expect(waits.nth(1)).toContainText("busy turn");
		await expect(page.locator(".obt-thread-line .obt-queue-chip")).toHaveText([
			/^Host full 15\/15 5m 3\ds$/,
			/^Busy turn 1m 2\ds$/,
		]);
		const history = page.getByRole("region", { name: "History" });
		await expect(history.locator("li")).toHaveCount(6);
		await page.screenshot({ path: `${out}/queue-task-page-${theme}.png` });

		// The age ticks while bb holds the message.
		const age = waits.nth(1).locator(".obt-queue-age");
		const first = await age.textContent();
		await expect(age).not.toHaveText(first ?? "", { timeout: 3000 });

		await dispatch(page, "qm_host");
		await expect(section.locator("[data-queue]")).toHaveCount(1);
		await expect(section.locator("[data-queue]")).toHaveAttribute(
			"data-queue",
			"busy_turn",
		);
		await page.screenshot({
			path: `${out}/queue-task-page-after-host-${theme}.png`,
		});
		await dispatch(page, "qm_busy");
		await expect(section).toHaveCount(0);
		await expect(page.locator(".obt-queue-chip")).toHaveCount(0);
		expect(errors).toEqual([]);
	});

test("thread tree queue chips", async ({ page }) => {
	await page.goto("/?path=tree&theme=light&queue=1");
	const chips = page.locator(".obt-tree-row .obt-queue-chip");
	await expect(chips).toHaveCount(2);
	await expect(
		page.locator('.obt-tree-row .obt-queue-chip[data-queue="host_full"]'),
	).toBeVisible();
	await expect(
		page.locator('.obt-tree-row .obt-queue-chip[data-queue="busy_turn"]'),
	).toBeVisible();
	await page.screenshot({ path: `${out}/queue-tree-light.png` });
	await dispatch(page, "qm_host");
	await dispatch(page, "qm_busy");
	await expect(chips).toHaveCount(0);
});
