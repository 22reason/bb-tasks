import { mkdirSync } from "node:fs";
import { type Page, expect, test } from "@playwright/test";
import { SECRET_INPUT_ID } from "./secret-fixtures";

// bb Tasks' masked secret input in the Inbox card, open, on a 390 px phone and a 1440 px desktop,
// light and dark: on screen right after the click, nothing past the edge, dummy values only.
// Screenshots land in $SHOTS_DIR/secret-input.
const out = `${process.env.SHOTS_DIR ?? "test-results/shots"}/secret-input`;
mkdirSync(out, { recursive: true });

const DUMMY = "dummy-PER9-harness-value";

const screens = [
	{
		name: "390",
		use: {
			viewport: { width: 390, height: 844 },
			isMobile: true,
			hasTouch: true,
			deviceScaleFactor: 2,
		},
	},
	{ name: "1440", use: { viewport: { width: 1440, height: 900 } } },
] as const;

/** Anything past the screen's sides, or a page wider than the screen. */
const overflow = (page: Page) =>
	page.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const problems: string[] = [];
		if (document.documentElement.scrollWidth > width)
			problems.push(`page ${document.documentElement.scrollWidth}px wide`);
		for (const element of document.querySelectorAll(
			"[aria-label='Secret input'], [aria-label='Secret input'] *",
		)) {
			const rect = element.getBoundingClientRect();
			if (!rect.width) continue;
			if (rect.right > width + 1 || rect.left < -1)
				problems.push(`${element.tagName.toLowerCase()}.${element.className} past the edge`);
		}
		return problems;
	});

/** The element sits inside the viewport, top to bottom. */
const onScreen = (page: Page, selector: string) =>
	page.evaluate((s) => {
		const rect = document.querySelector(s)!.getBoundingClientRect();
		return rect.top >= 0 && rect.bottom <= window.innerHeight;
	}, selector);

for (const screen of screens)
	test.describe(screen.name, () => {
		test.use(screen.use);
		for (const theme of ["light", "dark"] as const)
			test(`open ${theme}`, async ({ page }) => {
				const errors: string[] = [];
				page.on("pageerror", (error) => errors.push(error.message));
				await page.goto(`/?path=${encodeURIComponent(`inbox/${SECRET_INPUT_ID}`)}&theme=${theme}`);
				const card = page.locator(`[data-card="${SECRET_INPUT_ID}"]`);
				await card.getByRole("button", { name: /Fill in secrets/ }).click();
				const form = card.getByRole("form", { name: "Secret input" });
				await expect(form).toBeVisible();
				const boxes = form.locator("input");
				await expect(boxes).toHaveCount(2);
				for (const box of await boxes.all()) {
					await expect(box).toHaveAttribute("type", "password");
					await expect(box).toHaveAttribute("autocomplete", "off");
				}
				await expect(form).toContainText(/Goes to \/Users\/.+\/\.env on laptop, mode 600/);
				await expect(form.locator(".obt-secret-left")).toHaveText(/(10:00|9:5\d) left/);
				await expect(boxes.first()).toBeFocused();
				// On screen without scrolling: the first box and both buttons.
				expect(await onScreen(page, "[aria-label='Secret input'] input")).toBe(true);
				expect(await onScreen(page, "[aria-label='Secret input'] .obt-secret-buttons")).toBe(true);
				await boxes.first().fill(DUMMY);
				await form.screenshot({ path: `${out}/open-${screen.name}-${theme}.png`, animations: "disabled" });
				expect(await overflow(page)).toEqual([]);
				expect(page.url()).not.toContain(DUMMY);
				expect(errors).toEqual([]);
			});
	});

test("Save writes, clears the boxes and says where", async ({ page }) => {
	await page.goto(`/?path=${encodeURIComponent(`inbox/${SECRET_INPUT_ID}`)}&theme=light`);
	const card = page.locator(`[data-card="${SECRET_INPUT_ID}"]`);
	await card.getByRole("button", { name: /Fill in secrets/ }).click();
	const form = card.getByRole("form", { name: "Secret input" });
	await form.getByLabel("RECEIPTS_TOKEN").fill(DUMMY);
	await form.getByLabel("RECEIPTS_SIGNING_SECRET").fill(`${DUMMY}-2`);
	await form.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText(/Saved RECEIPTS_TOKEN, RECEIPTS_SIGNING_SECRET to \/Users\/.+\/\.env on laptop/)).toBeVisible();
	await expect(page.locator("input[type='password']")).toHaveCount(0);
	expect(await page.content()).not.toContain(DUMMY);
	expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(DUMMY);
});

test("Cancel closes it and the card offers Fill in secrets again", async ({ page }) => {
	await page.goto(`/?path=${encodeURIComponent(`inbox/${SECRET_INPUT_ID}`)}&theme=light`);
	const card = page.locator(`[data-card="${SECRET_INPUT_ID}"]`);
	await card.getByRole("button", { name: /Fill in secrets/ }).click();
	const form = card.getByRole("form", { name: "Secret input" });
	await form.getByLabel("RECEIPTS_TOKEN").fill(DUMMY);
	await form.getByRole("button", { name: "Cancel" }).click();
	await expect(card.getByText("Closed the input. Nothing was written.")).toBeVisible();
	await expect(card.locator('[data-secret-form="cancelled"]')).toBeVisible();
	await expect(card.getByRole("button", { name: /Fill in secrets/ })).toBeVisible();
	expect(await page.content()).not.toContain(DUMMY);
});
