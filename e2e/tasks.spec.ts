import { expect, test } from "@playwright/test";
import { openPanel, panel, press } from "./panel";

test("open a task from the list", async ({ page }) => {
	await openPanel(page, "tasks/all");
	const root = panel(page);
	await root.getByRole("button", { name: "All", exact: true }).click();
	const rows = root.locator(".obt-task-row");
	await expect(rows.first().or(root.getByText("No tasks here"))).toBeVisible();
	test.skip(!(await rows.count()), "No tasks on the board");
	const key = await rows.first().getAttribute("data-task");
	await panel(page).focus();
	await press(page, "Enter");
	await expect(root.locator(".obt-task-head")).toContainText(key ?? "");
	await expect(root.getByRole("region", { name: "Thread", exact: true })).toBeVisible();
	await expect(root.getByRole("region", { name: "Threads" })).toBeVisible();
});
