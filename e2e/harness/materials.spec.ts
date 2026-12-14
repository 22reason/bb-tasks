import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

// BRA-2 in the harness: the draft on main, its sources, and two OB attachments. The plugin's
// attachment route is answered here, as bb would after reading OB with the plugin's token.

const out = process.env.SHOTS_DIR ?? "test-results/shots";
mkdirSync(out, { recursive: true });

// A 2x2 PNG, so the image view has something real to draw.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGM4EaABRAwQCgAljgUBqTNxyAAAAABJRU5ErkJggg==",
	"base64",
);

async function serveAttachments(page: Page) {
	await page.route("**/api/v1/plugins/board-tasks/http/attachment?**", (route) => {
		const url = new URL(route.request().url());
		if (url.searchParams.get("id") === "att_chart")
			return route.fulfill({ status: 200, contentType: "image/png", body: PNG });
		return route.fulfill({ status: 200, contentType: "application/octet-stream", body: "%PDF-1.4" });
	});
}

const viewports = [
	{ name: "desktop", width: 1440, height: 900 },
	{ name: "phone", width: 390, height: 844 },
] as const;

for (const vp of viewports)
	for (const theme of ["light", "dark"] as const)
		test(`BRA-2 task page materials, ${vp.name} ${theme}`, async ({ page }) => {
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(error.message));
			await page.setViewportSize({ width: vp.width, height: vp.height });
			await serveAttachments(page);
			await page.goto(`/?path=${encodeURIComponent("task/BRA-2")}&fixture=bra2&theme=${theme}`);
			const section = page.getByRole("region", { name: "Materials" });
			await expect(section).toBeVisible();
			await expect(section.getByRole("button")).toHaveCount(4);
			await expect(section.getByText("on main · Description")).toHaveCount(2);
			await section.scrollIntoViewIfNeeded();
			await page.screenshot({ path: `${out}/materials-task-${vp.name}-${theme}.png` });

			// Rows are tap targets of at least 40 px and fit the width.
			for (const box of await section.getByRole("button").evaluateAll((rows) =>
				rows.map((row) => row.getBoundingClientRect().toJSON() as DOMRect),
			)) {
				expect(box.height).toBeGreaterThanOrEqual(40);
				expect(box.right).toBeLessThanOrEqual(vp.width);
			}

			await section.getByRole("button", { name: /Northwind\.md/ }).click();
			const sheet = page.getByRole("dialog", { name: "Northwind.md" });
			await expect(sheet).toBeVisible();
			await expect(sheet.getByTestId("bb-file-preview")).toHaveAttribute(
				"data-path",
				"/Users/ada/notes/Case studies/Northwind.md",
			);
			await expect(sheet.getByText("Northwind cut compressor downtime", { exact: false })).toBeVisible();
			const sheetBox = (await sheet.boundingBox())!;
			if (vp.name === "phone") {
				// Full screen on a phone.
				expect(Math.round(sheetBox.width)).toBe(vp.width);
				expect(Math.round(sheetBox.height)).toBe(vp.height);
			} else expect(sheetBox.width).toBeLessThan(vp.width);
			await page.screenshot({ path: `${out}/materials-preview-${vp.name}-${theme}.png` });
			await sheet.getByRole("button", { name: "Close" }).click();
			await expect(sheet).toBeHidden();

			await section.getByRole("button", { name: /savings-chart\.png/ }).click();
			const image = page.getByRole("dialog", { name: "savings-chart.png" });
			await expect(image.getByRole("img")).toBeVisible();
			expect(await image.getByRole("img").evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(2);
			await expect(image.getByRole("link", { name: /Download/ })).toBeVisible();
			await page.screenshot({ path: `${out}/materials-image-${vp.name}-${theme}.png` });
			await page.keyboard.press("Escape");
			await expect(image).toBeHidden();
			expect(errors).toEqual([]);
		});

for (const vp of viewports)
	test(`review card materials, ${vp.name}`, async ({ page }) => {
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await page.setViewportSize({ width: vp.width, height: vp.height });
		await page.goto(`/?path=inbox&fixture=bra2&theme=light`);
		const card = page.locator('[data-card="5301"]');
		// The phone layout opens a card under its row.
		if (!(await card.isVisible())) await page.locator('[data-entry="5301"]').click();
		const section = card.getByRole("region", { name: "Materials" });
		await expect(section).toBeVisible();
		await expect(section.getByRole("button")).toHaveCount(4);
		await section.scrollIntoViewIfNeeded();
		await page.screenshot({ path: `${out}/materials-card-${vp.name}.png` });
		await section.getByRole("button", { name: /Northwind - sources\.md/ }).click();
		await expect(page.getByRole("dialog", { name: "Northwind - sources.md" })).toBeVisible();
		expect(errors).toEqual([]);
	});
