import { defineConfig, devices } from "@playwright/test";

// Specs run against a live bb web client with board-tasks installed. Point
// them elsewhere with E2E_BASE_URL, and set E2E_PANEL_ROUTE to the panel's
// route (e.g. "/plugins/board-tasks/tasks") to skip opening it from the nav.
export default defineConfig({
	testDir: "e2e",
	testIgnore: ["harness/**"],
	timeout: 60_000,
	expect: { timeout: 10_000 },
	retries: 0,
	reporter: [["list"]],
	use: {
		baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:38886",
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
	},
	projects: [
		{
			name: "light",
			use: {
				...devices["Desktop Chrome"],
				colorScheme: "light",
				viewport: { width: 1440, height: 900 },
			},
		},
		{
			name: "dark",
			use: {
				...devices["Desktop Chrome"],
				colorScheme: "dark",
				viewport: { width: 1440, height: 900 },
			},
		},
	],
});
