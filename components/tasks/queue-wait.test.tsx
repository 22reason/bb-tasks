// @vitest-environment jsdom
// bb's queue on the task page, the thread tree, the thread tab and bb's sidebar rows: host full
// and busy turn shown apart, the age ticking, and every trace gone once bb dispatches.
import { cleanup, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskTab } from "../../app/thread-tabs";
import {
	detailFixture,
	makeBoard,
	mainThread,
	orchestrator,
	STATUSES,
	taskFixture,
	worker,
} from "../../app/test-fixtures";
import { app, mountPanel, NoopResizeObserver } from "../../app/test-helpers";
import { CHANGED_CHANNEL } from "../../shared/contract";
import type { QueueWait } from "../../shared/queue";

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", NoopResizeObserver);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const hostFull = (queuedAt: number): QueueWait => ({
	id: "qm_host",
	thread: worker,
	from: orchestrator,
	reason: { is: "host_full", running: 15, limit: 15, host: "main" },
	queuedAt,
});
const busy = (queuedAt: number): QueueWait => ({
	id: "qm_busy",
	thread: orchestrator,
	from: worker,
	reason: { is: "busy_turn" },
	queuedAt,
	fromTitle: "LIN-7: Receipt view",
});

function boardWithLin7() {
	const seven = taskFixture(7, {
		status: STATUSES[0],
		threads: [
			{
				thread: worker,
				as: "worker",
				title: "LIN-7: Receipt view",
				glyph: "working",
			},
			{
				thread: orchestrator,
				as: "owner",
				title: "LIN orchestrator",
				glyph: "working",
			},
		],
	});
	const board = makeBoard({ tasks: [seven] });
	board.state.detail = detailFixture(seven, {
		history: {
			queue: [
				{
					thread: worker,
					from: orchestrator,
					reason: "host_full",
					text: "waited",
					queuedAt: Date.UTC(2026, 10, 19, 14, 2, 10),
					acceptedAt: Date.UTC(2026, 10, 19, 14, 7, 44),
					at: Date.UTC(2026, 10, 19, 14, 7, 44),
				},
			],
			childStart: {
				at: Date.UTC(2026, 10, 19, 14, 8),
				thread: worker,
				text: "Worker started",
			},
			pr: {
				at: Date.UTC(2026, 10, 19, 15),
				text: "Opened PR #42",
				url: "https://github.com/acme/app/pull/42",
			},
			merge: {
				at: Date.UTC(2026, 10, 19, 16),
				text: "Merged as 3f2c1ab9e0d4",
				sha: "3f2c1ab9e0d4",
			},
			deploy: {
				at: Date.UTC(2026, 10, 19, 16, 30),
				text: "Live on production",
			},
			report: { at: Date.UTC(2026, 10, 19, 17), text: "Receipt view shipped" },
		},
	});
	return board;
}

const changed = { scopes: ["queue"], ids: [], live: "live", at: 0 };

describe("bb's queue on bb Tasks", () => {
	it("shows host full and busy turn apart on the task page, ticks the age and clears after dispatch", async () => {
		const board = boardWithLin7();
		const t = Date.now();
		board.state.queue = [hostFull(t - 334_000), busy(t - 83_000)];
		const view = mountPanel(board, "task/LIN-7");
		const section = await view.findByRole("region", { name: "Queued in bb" });
		const waits = [...section.querySelectorAll<HTMLElement>("[data-queue]")];
		expect(waits.map((w) => w.dataset.queue)).toEqual([
			"host_full",
			"busy_turn",
		]);
		expect(waits[0]!.textContent).toContain("host main full, 15 of 15 running");
		expect(waits[0]!.textContent).toMatch(
			/Queued .+ · LIN orchestrator to LIN-7: Receipt view$/,
		);
		expect(waits[1]!.textContent).toContain("busy turn");
		expect(waits[1]!.textContent).toContain(
			"LIN-7: Receipt view to LIN orchestrator",
		);
		// Chips on the task's thread rows, one reason each.
		const chips = [
			...view.container.querySelectorAll<HTMLElement>(
				".obt-thread-line .obt-queue-chip",
			),
		];
		expect(chips.map((c) => c.textContent)).toEqual([
			expect.stringMatching(/^Host full 15\/15 5m 3[45]s$/),
			expect.stringMatching(/^Busy turn 1m 2[345]s$/),
		]);
		// The age ticks until bb accepts the message.
		const age = waits[1]!.querySelector(".obt-queue-age")!;
		const before = age.textContent;
		await waitFor(() => expect(age.textContent).not.toBe(before), {
			timeout: 2500,
		});

		// bb dispatches the host-full message: only the busy one stays.
		board.state.queue = [busy(t - 83_000)];
		await view.emitRealtime(CHANGED_CHANNEL, changed);
		await waitFor(() =>
			expect(
				[
					...view.container.querySelectorAll<HTMLElement>(".obt-queue-wait"),
				].map((w) => w.dataset.queue),
			).toEqual(["busy_turn"]),
		);
		// Then the busy one: the section and the chips go.
		board.state.queue = [];
		await view.emitRealtime(CHANGED_CHANNEL, changed);
		await waitFor(() =>
			expect(view.queryByRole("region", { name: "Queued in bb" })).toBeNull(),
		);
		expect(view.container.querySelector(".obt-queue-chip")).toBeNull();
	});

	it("shows the task history: queued and accepted, child start, PR, merge, deploy and report", async () => {
		const view = mountPanel(boardWithLin7(), "task/LIN-7");
		const history = await view.findByRole("region", { name: "History" });
		const rows = [...history.querySelectorAll<HTMLElement>("li")];
		expect(rows.map((r) => r.dataset.history)).toEqual([
			"queue",
			"start",
			"pr",
			"merge",
			"deploy",
			"report",
		]);
		expect(rows[0]!.textContent).toMatch(
			/^Queuedhost full, waited 5m 34s \(queued .+, accepted .+\)/,
		);
		expect(rows[2]!.querySelector("a")?.getAttribute("href")).toBe(
			"https://github.com/acme/app/pull/42",
		);
	});

	it("puts the chip on the thread tree and bb's sidebar rows", async () => {
		const board = makeBoard();
		board.state.queue = [hostFull(Date.now() - 5_000)];
		const tree = mountPanel(board, "tree");
		await waitFor(() =>
			expect(
				tree.container.querySelector(".obt-tree-row .obt-queue-chip")
					?.textContent,
			).toMatch(/^Host full 15\/15/),
		);
		cleanup();

		const registration = app.threadRowMetadata.find((r) => r.id === "queue");
		expect(registration).toBeDefined();
		const Row = () => {
			const data = registration!.useData!({
				threads: [{ id: worker }, { id: mainThread }],
			} as never);
			const Badge = registration!.component;
			return (
				<div>
					<span data-row={worker}>
						<Badge thread={{ id: worker } as never} data={data} />
					</span>
					<span data-row={mainThread}>
						<Badge thread={{ id: mainThread } as never} data={data} />
					</span>
				</div>
			);
		};
		const rows = renderSlot({ component: Row }, {}, { rpc: board.handlers });
		await waitFor(() =>
			expect(
				rows.container
					.querySelector(`[data-row=${worker}] .obt-queue-chip`)
					?.getAttribute("data-queue"),
			).toBe("host_full"),
		);
		expect(
			rows.container.querySelector(`[data-row=${mainThread}] .obt-queue-chip`),
		).toBeNull();
	});

	it("shows this thread's wait in the side panel's Task tab", async () => {
		const board = makeBoard();
		board.state.queue = [busy(Date.now() - 1_000)];
		const tab = renderSlot(
			{ component: TaskTab },
			{ threadId: orchestrator, environment: null },
			{ rpc: board.handlers },
		);
		const section = await tab.findByRole("region", { name: "Queued in bb" });
		expect(section.textContent).toContain("LIN-7: Receipt view to this thread");
	});
});
