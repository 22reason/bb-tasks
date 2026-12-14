import { expect, test } from "@playwright/test";
import { UNDO_MS, openPanel, panel, press } from "./panel";

// Needs at least one waiting decision on the board. The run on main seeds one;
// without it the test is skipped, not passed.
test("answer a decision with a key, undo, answer again, see it answered", async ({
	page,
}) => {
	await openPanel(page, "inbox");
	const root = panel(page);
	const decisions = root.locator(
		".obt-inbox-card [data-card][data-kind='decision']",
	);
	const rows = root.locator(".obt-inbox-row");
	await expect(
		rows.first().or(root.getByText("Nothing waits on you")),
	).toBeVisible();
	// Walk to the first decision.
	const count = await rows.count();
	for (let i = 0; i < count && !(await decisions.count()); i++)
		await press(page, "j");
	test.skip(
		!(await decisions.count()),
		"No waiting decision on the board to answer",
	);

	const id = await decisions.getAttribute("data-card");
	const pickKey = (await root
		.locator(".obt-key-footer")
		.getByText(/Take the pick/)
		.count())
		? "p"
		: "1";
	const row = root.locator(`.obt-inbox-row[data-entry="${id}"]`);

	await press(page, pickKey);
	await expect(row).toHaveCount(0);
	await expect(root.locator(".obt-undo")).toBeVisible();

	await press(page, "u");
	await expect(row).toHaveCount(1);
	await expect(root.locator(`[data-card="${id}"]`)).toBeVisible();
	await expect(root.locator(".obt-undo")).toHaveCount(0);

	await root.locator(`.obt-inbox-row[data-entry="${id}"]`).click();
	await panel(page).focus();
	await press(page, pickKey);
	await expect(row).toHaveCount(0);
	await page.waitForTimeout(UNDO_MS + 500);
	await expect(root.locator(".obt-undo")).toHaveCount(0);

	await press(page, "g", "a");
	await expect(
		root.locator(`.obt-inbox-row[data-entry="${id}"]`),
	).toBeVisible();
	await root.locator(`.obt-inbox-row[data-entry="${id}"]`).click();
	await expect(
		root.locator(`[data-card="${id}"] [data-delivery]`),
	).toBeVisible();
});
