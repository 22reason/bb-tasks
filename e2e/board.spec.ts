import { expect, test } from "@playwright/test";
import { openPanel, panel, press } from "./panel";

test("open the Board and reply on a thread", async ({ page }) => {
	await openPanel(page, "board");
	const root = panel(page);
	const channels = root
		.getByRole("navigation", { name: "Channels" })
		.locator(".obt-nav-row");
	await expect(channels.first()).toBeVisible();
	// Prefer a task channel; any channel with a thread will do.
	const tasks = channels.filter({ hasText: /^#?\s*tasks\// });
	await ((await tasks.count()) ? tasks.first() : channels.first()).click();
	const threads = root.locator(".obt-board-row");
	await expect(
		threads.first().or(root.getByText("No threads in this channel")),
	).toBeVisible();
	test.skip(!(await threads.count()), "The channel has no threads");
	await threads.first().click();
	await expect(root.locator(".obt-board-thread")).toBeVisible();
	await panel(page).focus();
	await press(page, "r");
	const text = `e2e reply ${Date.now()}`;
	await root.getByRole("textbox", { name: /^Reply to #/ }).fill(text);
	await press(page, "ControlOrMeta+Enter");
	await expect(
		root.locator(".obt-board-message", { hasText: text }),
	).toBeVisible();
});
