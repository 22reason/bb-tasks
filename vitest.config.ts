import { defineConfig } from "vitest/config";

// unit: pure, no network. server: against a local open-board that tests/server/ob.setup.ts
// starts with wrangler dev (OB_DIR, default ../open-board) and stops after the run.
// Both run with --js-regexp-modifiers so (?i:...) in schema patterns compiles the way V8 in
// workerd compiles it.
const execArgv = ["--js-regexp-modifiers"];

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "unit",
					include: ["tests/unit/**/*.test.ts", "shared/**/*.test.ts"],
					environment: "node",
					pool: "forks",
					poolOptions: { forks: { execArgv } },
				},
			},
			{
				test: {
					name: "server",
					include: ["tests/server/**/*.test.ts"],
					exclude: ["tests/server/cold.test.ts"],
					environment: "node",
					pool: "forks",
					poolOptions: { forks: { execArgv } },
					globalSetup: ["tests/server/ob.setup.ts"],
					testTimeout: 60_000,
					hookTimeout: 120_000,
				},
			},
			{
				// Starts its own OB and times cold writes: after every other project, alone.
				test: {
					name: "cold",
					include: ["tests/server/cold.test.ts"],
					environment: "node",
					pool: "forks",
					poolOptions: { forks: { execArgv } },
					sequence: { groupOrder: 1 },
					testTimeout: 600_000,
					hookTimeout: 120_000,
				},
			},
			{
				test: {
					name: "app",
					include: [
						"app/**/*.test.{ts,tsx}",
						"lib/**/*.test.{ts,tsx}",
						"components/**/*.test.{ts,tsx}",
						"hooks/**/*.test.{ts,tsx}",
					],
					// Playwright specs under e2e/ run on their own against a live bb.
					exclude: ["**/node_modules/**", "**/dist/**", "e2e/**"],
				},
			},
		],
	},
});
