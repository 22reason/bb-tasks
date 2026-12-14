// @vitest-environment jsdom
// The task list with 500 tasks: it mounts, scrolls to the end and walks with
// j inside a budget. jsdom does no layout or paint, so these numbers cover
// React and the virtualizer only; the Playwright harness measures the browser.
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeBoard, taskFixture } from "./test-fixtures";
import {
	ITEM_HEIGHT,
	NoopResizeObserver,
	mountPanel,
	press,
} from "./test-helpers";

/** Budgets, in ms, about 3x what an M-series Mac measures (see the PR body). */
export const BUDGET = { mount: 250, scroll: 800, walk: 2000 };
const COUNT = 500;

beforeEach(() => vi.stubGlobal("ResizeObserver", NoopResizeObserver));
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it(`renders ${COUNT} tasks virtualized, and mounts, scrolls and walks within budget`, async () => {
	const tasks = Array.from({ length: COUNT }, (_, i) =>
		taskFixture(i + 1, { status: { is: "working" } }),
	);
	const board = makeBoard({ tasks });
	const viewportHeight = 800;

	const mountStart = performance.now();
	const view = mountPanel(board, "tasks/all", { viewportHeight });
	await waitFor(
		() => expect(document.querySelector('[data-task="LIN-1"]')).toBeTruthy(),
		{ interval: 1 },
	);
	const mount = performance.now() - mountStart;

	const rendered = document.querySelectorAll(".obt-task-row").length;
	// Only the viewport plus the overscan is in the DOM, never all 500.
	expect(rendered).toBeGreaterThan(viewportHeight / ITEM_HEIGHT - 1);
	expect(rendered).toBeLessThan(60);

	const scroller = document.querySelector<HTMLElement>(".obt-task-list")!;
	const steps = 25;
	const scrollStart = performance.now();
	for (let step = 1; step <= steps; step++) {
		await act(async () => {
			scroller.scrollTop = Math.round(
				((COUNT * ITEM_HEIGHT - viewportHeight) * step) / steps,
			);
			fireEvent.scroll(scroller);
		});
	}
	await waitFor(
		() =>
			expect(document.querySelector(`[data-task="LIN-${COUNT}"]`)).toBeTruthy(),
		{ interval: 1 },
	);
	const scroll = performance.now() - scrollStart;
	expect(document.querySelectorAll(".obt-task-row").length).toBeLessThan(60);

	// j walks the cursor; each press re-renders only the window.
	await act(async () => {
		scroller.scrollTop = 0;
		fireEvent.scroll(scroller);
	});
	const walkStart = performance.now();
	for (let i = 0; i < 100; i++) press(view.container, "j");
	await waitFor(() =>
		expect(
			document
				.querySelector(".obt-task-row[aria-current='true']")
				?.getAttribute("data-task"),
		).toBe("LIN-101"),
	);
	const walk = performance.now() - walkStart;

	console.info(
		`[perf] ${COUNT} tasks: mount ${mount.toFixed(1)} ms, scroll to end in ${steps} steps ${scroll.toFixed(1)} ms, 100 j presses ${walk.toFixed(1)} ms, ${rendered} rows in the DOM`,
	);
	expect(mount).toBeLessThan(BUDGET.mount);
	expect(scroll).toBeLessThan(BUDGET.scroll);
	expect(walk).toBeLessThan(BUDGET.walk);
});
