import { mkdirSync } from "node:fs";
import { type Page, expect, test } from "@playwright/test";
import { SECRET_FORM_IDS } from "./secret-fixtures";

// bb's secret form on a secret item, in every state, on a 390 px phone and on a desktop, light
// and dark. Screenshots land in $SHOTS_DIR/secret-form.
const out = `${process.env.SHOTS_DIR ?? "test-results/shots"}/secret-form`;
mkdirSync(out, { recursive: true });

const states = [
	{
		state: "none",
		id: "5134",
		text: /Fill in secrets opens a masked input here for RECEIPTS_TOKEN/,
		open: false,
		tag: null,
	},
	{
		state: "asking",
		id: SECRET_FORM_IDS.asking,
		text: /Asked LIN-7: Receipt view to open bb's secret form/,
		open: true,
		tag: /^· Asking the thread$/,
	},
	{
		state: "waiting",
		id: SECRET_FORM_IDS.waiting,
		text: /bb's secret form is open in LIN-7: Receipt view\s*\d+:\d\d left/,
		open: true,
		tag: /^· Form open, \d+:\d\d left$/,
	},
	{
		state: "submitted",
		id: SECRET_FORM_IDS.submitted,
		text: /You submitted the form\. bb is writing RECEIPTS_TOKEN, RECEIPTS_SIGNING_SECRET to \/Users\/.+\/\.env/,
		open: false,
		tag: /^· Confirming the write$/,
	},
	{
		state: "failed",
		id: SECRET_FORM_IDS.failed,
		text: /bb didn't write the file: The file changed twice while bb wrote it, so bb wrote nothing\./,
		open: false,
		tag: /^· Write failed$/,
	},
	{
		state: "unconfirmed",
		id: SECRET_FORM_IDS.unconfirmed,
		text: /You submitted the form, but the thread never said whether bb wrote the file\..*Otherwise Fill in secrets opens the form again/,
		open: false,
		tag: /^· Write unconfirmed$/,
	},
	{
		state: "written",
		id: SECRET_FORM_IDS.written,
		text: /bb wrote RECEIPTS_TOKEN, RECEIPTS_SIGNING_SECRET to \/Users\/.+\/\.env on laptop/,
		open: false,
		tag: /^· Written$/,
	},
	{
		state: "cancelled",
		id: SECRET_FORM_IDS.cancelled,
		text: /The form closed: The command that opened it stopped\./,
		open: false,
		tag: /^· Form closed$/,
	},
	{
		state: "expired",
		id: SECRET_FORM_IDS.expired,
		text: /The form expired: No one filled it in before it timed out\./,
		open: false,
		tag: /^· Form expired$/,
	},
] as const;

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
	{ name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
] as const;

/** Anything wider than the screen, or a box that scrolls sideways. */
const overflow = (page: Page) =>
	page.evaluate(() => {
		const width = document.documentElement.clientWidth;
		const problems: string[] = [];
		if (document.documentElement.scrollWidth > width)
			problems.push(`page ${document.documentElement.scrollWidth}px wide`);
		for (const element of document.querySelectorAll(
			"[data-secret-form], [data-secret-form] *",
		)) {
			const rect = element.getBoundingClientRect();
			if (!rect.width) continue;
			if (rect.right > width + 1 || rect.left < -1)
				problems.push(
					`${element.tagName.toLowerCase()}.${element.className} past the edge`,
				);
		}
		return problems;
	});

for (const screen of screens)
	test.describe(screen.name, () => {
		test.use(screen.use);
		for (const theme of ["light", "dark"] as const)
			for (const s of states)
				test(`${s.state} ${theme}`, async ({ page }) => {
					const errors: string[] = [];
					page.on("pageerror", (error) => errors.push(error.message));
					await page.goto(
						`/?path=${encodeURIComponent(`${s.state === "written" ? "answered" : "inbox"}/${s.id}`)}&theme=${theme}`,
					);
					const card = page.locator(`[data-card="${s.id}"]`);
					const panel = card.locator(`[data-secret-form="${s.state}"]`);
					await expect(panel).toBeVisible();
					await expect(panel).toHaveText(s.text);
					await expect(
						card.getByRole("button", { name: /Open the form/ }),
					).toHaveCount(s.open ? 1 : 0);
					await expect(
						card.getByRole("button", { name: /Fill in secrets/ }),
					).toHaveCount(s.state === "written" ? 0 : 1);
					const tag = page.locator(`[data-entry="${s.id}"] .obt-secret-tag`);
					if (s.tag) await expect(tag).toHaveText(s.tag);
					else await expect(tag).toHaveCount(0);
					await card.scrollIntoViewIfNeeded();
					await card.screenshot({
						path: `${out}/${s.state}-${screen.name}-${theme}.png`,
						animations: "disabled",
					});
					expect(await overflow(page)).toEqual([]);
					expect(errors).toEqual([]);
				});
	});

test("the waiting countdown ticks", async ({ page }) => {
	await page.goto(`/?path=inbox%2F${SECRET_FORM_IDS.waiting}&theme=light`);
	const left = page.locator(
		`[data-card="${SECRET_FORM_IDS.waiting}"] .obt-secret-left`,
	);
	await expect(left).toHaveText(/\d+:\d\d left/);
	const first = await left.textContent();
	await expect(left).not.toHaveText(first!, { timeout: 3000 });
});

test("Use bb's form in the thread on an expired form asks again on the same item", async ({
	page,
}) => {
	await page.goto(`/?path=inbox%2F${SECRET_FORM_IDS.expired}&theme=light`);
	const card = page.locator(`[data-card="${SECRET_FORM_IDS.expired}"]`);
	await card.getByRole("button", { name: /Use bb's form in the thread/ }).click();
	await expect(card.locator('[data-secret-form="asking"]')).toBeVisible();
	await expect(
		card.getByText("Asked the thread to open bb's secret form"),
	).toBeVisible();
	await expect(
		page.locator(`[data-card="${SECRET_FORM_IDS.expired}"]`),
	).toHaveCount(1);
	await card.screenshot({ path: `${out}/retry-desktop-light.png` });
});
