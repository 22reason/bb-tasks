import { expect, type Locator, type Page } from "@playwright/test";

/** How long the app holds an answer before it sends it (shared/contract.ts UNDO_MS). */
export const UNDO_MS = 4000;

const route = process.env.E2E_PANEL_ROUTE ?? null;
const navLabel = process.env.E2E_NAV_LABEL ?? "Tasks";

/** The plugin's page root: keys go here. */
export const panel = (page: Page): Locator =>
	page.locator("[data-keyroot][aria-label='bb Tasks']");

/**
 * Opens the Tasks panel at a sub-path. With E2E_PANEL_ROUTE it loads the URL;
 * without it, it opens the panel from bb's nav and moves with the panel's keys.
 */
export async function openPanel(
	page: Page,
	subPath: "" | "inbox" | "answered" | "tasks/all" | "board",
) {
	if (route) {
		await page.goto(`${route.replace(/\/$/, "")}/${subPath}`);
	} else {
		await page.goto("/");
		await page
			.getByRole("link", { name: navLabel })
			.or(page.getByRole("button", { name: navLabel }))
			.first()
			.click();
		await expect(panel(page)).toBeVisible();
		const keys: Record<typeof subPath, string | null> = {
			"": "g h",
			inbox: "g i",
			answered: "g a",
			"tasks/all": "g t",
			board: "g b",
		};
		await pressSequence(page, keys[subPath]);
	}
	await expect(panel(page)).toBeVisible();
	await panel(page).focus();
}

async function pressSequence(page: Page, sequence: string | null) {
	if (!sequence) return;
	await panel(page).focus();
	for (const key of sequence.split(" ")) await page.keyboard.press(key);
}

/** Presses keys on the page root, the way the user does. */
export async function press(page: Page, ...keys: string[]) {
	for (const key of keys) await page.keyboard.press(key);
}
