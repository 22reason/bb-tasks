import { mkdirSync } from "node:fs";
import { type Page, expect, test } from "@playwright/test";

// The home tab's inbox column: drag, keys, double-click reset, kept per device.
const out = process.env.SHOTS_DIR ?? "test-results/shots";
mkdirSync(out, { recursive: true });
const KEY = "board-tasks:home-inbox-width";

const handleOf = (page: Page) =>
	page.getByRole("separator", { name: "Resize the inbox" });
const inboxWidth = async (page: Page) =>
	Math.round((await page.locator(".obt-home-inbox").boundingBox())!.width);
const valueOf = async (page: Page) =>
	Number(await handleOf(page).getAttribute("aria-valuenow"));

async function drag(page: Page, by: number) {
	const box = (await handleOf(page).boundingBox())!;
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + by / 2, y, { steps: 4 });
	await page.mouse.move(x + by, y, { steps: 4 });
	await page.mouse.up();
}

test("drag, keys and double-click size the inbox, and the width sticks", async ({
	page,
}) => {
	await page.goto("/?path=&theme=light");
	const handle = handleOf(page);
	await expect(handle).toBeVisible();
	const min = Number(await handle.getAttribute("aria-valuemin"));
	const max = Number(await handle.getAttribute("aria-valuemax"));
	expect(min).toBe(320);
	const start = await valueOf(page);
	expect(start).toBe(520);
	expect(await inboxWidth(page)).toBe(start);

	// Left widens the inbox.
	await drag(page, -120);
	expect(await valueOf(page)).toBe(640);
	expect(await inboxWidth(page)).toBe(640);
	expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
		"640",
	);

	await page.reload();
	await expect(handle).toBeVisible();
	expect(await valueOf(page)).toBe(640);

	// Past the ends it stops at the bounds.
	await drag(page, 2000);
	expect(await valueOf(page)).toBe(min);
	await drag(page, -2000);
	expect(await valueOf(page)).toBe(max);

	await handle.focus();
	await page.keyboard.press("Home");
	expect(await valueOf(page)).toBe(min);
	await page.keyboard.press("ArrowLeft");
	expect(await valueOf(page)).toBe(min + 16);
	await page.keyboard.press("Shift+ArrowLeft");
	expect(await valueOf(page)).toBe(min + 80);
	await page.keyboard.press("ArrowRight");
	expect(await valueOf(page)).toBe(min + 64);
	await page.keyboard.press("End");
	expect(await valueOf(page)).toBe(max);
	expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
		String(max),
	);

	await handle.dblclick();
	expect(await valueOf(page)).toBe(start);
	expect(
		await page.evaluate((key) => localStorage.getItem(key), KEY),
	).toBeNull();
});

test("a quick flick saves where it let go", async ({ page }) => {
	await page.goto("/?path=&theme=light");
	const handle = handleOf(page);
	await expect(handle).toBeVisible();
	// Down, one move and up in one task: React hasn't rendered the move yet.
	await handle.evaluate((element) => {
		const box = element.getBoundingClientRect();
		const at = (type: string, x: number) =>
			element.dispatchEvent(
				new PointerEvent(type, {
					bubbles: true,
					button: 0,
					pointerId: 1,
					clientX: x,
					clientY: box.top + 50,
				}),
			);
		const x = box.left + box.width / 2;
		at("pointerdown", x);
		at("pointermove", x - 100);
		at("pointerup", x - 100);
	});
	await expect(handle).toHaveAttribute("aria-valuenow", "620");
	expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
		"620",
	);
	await page.reload();
	await expect(handle).toHaveAttribute("aria-valuenow", "620");
});

test("a click without a move saves nothing and focuses the handle", async ({
	page,
}) => {
	await page.goto("/?path=&theme=light");
	const handle = handleOf(page);
	await expect(handle).toBeVisible();
	await handle.click();
	await expect(handle).toBeFocused();
	expect(await valueOf(page)).toBe(520);
	expect(
		await page.evaluate((key) => localStorage.getItem(key), KEY),
	).toBeNull();
	// The default still follows the window: 45% of a narrower home, capped at 520.
	await page.setViewportSize({ width: 1240, height: 900 });
	await expect(handle).toHaveAttribute("aria-valuenow", "450");
	await page.setViewportSize({ width: 1600, height: 900 });
	await expect(handle).toHaveAttribute("aria-valuenow", "520");
	expect(
		await page.evaluate((key) => localStorage.getItem(key), KEY),
	).toBeNull();
});

test.describe("with a coarse pointer", () => {
	test.use({ hasTouch: true });
	test("the grip is finger-wide", async ({ page }) => {
		await page.goto("/?path=&theme=light");
		const box = await handleOf(page).boundingBox();
		expect(box!.width).toBeGreaterThanOrEqual(24);
	});
});

for (const theme of ["light", "dark"] as const)
	test(`home handle ${theme}`, async ({ page }) => {
		await page.goto(`/?path=&theme=${theme}`);
		const handle = handleOf(page);
		await expect(handle).toBeVisible();
		await handle.hover();
		await page.screenshot({
			path: `${out}/home-resize-${theme}.png`,
			animations: "disabled",
		});
	});

test.describe("on a phone", () => {
	test.use({
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	});
	test("no handle where the columns switch", async ({ page }) => {
		await page.goto("/?path=&theme=light");
		await expect(page.locator(".obt-inbox-row").first()).toBeVisible();
		await expect(handleOf(page)).toHaveCount(0);
	});
});
