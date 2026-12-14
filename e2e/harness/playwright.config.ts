import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.HARNESS_PORT ?? 5199);

// Screenshots and browser timings from the local harness. No bb needed:
// npx playwright test -c e2e/harness/playwright.config.ts
export default defineConfig({
	testDir: ".",
	testMatch: "*.spec.ts",
	timeout: 60_000,
	reporter: [["list"]],
	use: {
		baseURL: `http://127.0.0.1:${port}`,
		...devices["Desktop Chrome"],
		viewport: { width: 1440, height: 900 },
	},
	webServer: {
		// The dev server: the SDK test renderer needs React's dev build (act), so
		// timings here are an upper bound on what bb ships.
		command: "npx vite --config vite.config.ts",
		cwd: new URL(".", import.meta.url).pathname,
		url: `http://127.0.0.1:${port}/`,
		reuseExistingServer: false,
		timeout: 60_000,
	},
});
