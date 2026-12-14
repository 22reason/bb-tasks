// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { CHANGED_CHANNEL, ITEM_KINDS, KEYS, UNDO_MS } from "../shared/contract";
import type { InboxEntry } from "../shared/model";
import { STATUS_LABELS, tomorrowAtNine } from "../lib/format";
import {
	STATUSES,
	answerFixture,
	asEntry,
	boardRow,
	bra2Fixture,
	detailFixture,
	holdFixture,
	itemFixture,
	makeBoard,
	now,
	orchestrator,
	overviewFixture,
	taskFixture,
	worker,
} from "./test-fixtures";
import { InboxTab, TaskTab } from "./thread-tabs";
import {
	NoopResizeObserver,
	app,
	callsOf,
	mountPanel,
	press,
	pressAll,
} from "./test-helpers";

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", NoopResizeObserver);
	// Timers run on their own; tests jump them past the undo window.
	vi.useFakeTimers({ shouldAdvanceTime: true, now });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const passUndo = () => act(() => vi.advanceTimersByTimeAsync(UNDO_MS + 50));
const card = () => document.querySelector<HTMLElement>("[data-card]");
const selectedRow = () =>
	document.querySelector<HTMLElement>(".obt-inbox-row[aria-current='true']");
const footerKeys = () =>
	[...document.querySelectorAll(".obt-key-footer > span")].map(
		(span) => span.textContent ?? "",
	);

describe("Inbox cards", () => {
	it("shows a card for every item kind with the filer's pick marked", async () => {
		const entries = ITEM_KINDS.map((kind, index) =>
			asEntry(itemFixture(kind, { id: String(5200 + index) })),
		);
		const board = makeBoard({ entries });
		const view = mountPanel(board, "inbox");
		for (const entry of entries) {
			if (entry.is !== "item") continue;
			await view.findByText(entry.item.ask.ask, { selector: ".obt-row-title" });
		}
		fireEvent.click(
			view.getByText("Where should receipt photos live?", {
				selector: ".obt-row-title",
			}),
		);
		const decision = card()!;
		expect(
			within(decision).getByText("Filer's pick").closest("button")?.textContent,
		).toContain("Keep photos on the phone");
		expect(decision.dataset.kind).toBe("decision");
	});

	it("puts due items first, then stopped work with held tasks, then the rest, snoozed last", async () => {
		const due = itemFixture("question", {
			id: "5301",
			band: "due",
			dueAt: now + 3600_000,
			ask: { ask: "Due question" },
		});
		const stopped = itemFixture("failed", {
			id: "5302",
			ask: { ask: "Stopped failure" },
		});
		const goesOn = itemFixture("decision", {
			id: "5303",
			ask: { ask: "Goes on decision" },
		});
		const snoozed = itemFixture("question", {
			id: "5304",
			snooze: { until: "change", atRevision: 1 },
			snoozedNow: true,
			ask: { ask: "Snoozed question" },
		});
		const hold = holdFixture();
		const board = makeBoard({
			entries: [snoozed, goesOn, asEntryHold(hold), stopped, due].map((e) =>
				"is" in e ? e : asEntry(e),
			),
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Due question", { selector: ".obt-row-title" });
		const bands = [...document.querySelectorAll(".obt-band")].map((band) =>
			band.getAttribute("aria-label"),
		);
		expect(bands).toEqual([
			"Due soon",
			"Work stopped",
			"Work goes on",
			"Snoozed",
		]);
		const stoppedBand = view.getByRole("region", { name: "Work stopped" });
		expect(within(stoppedBand).getByText(hold.task.title)).toBeTruthy();
		expect(within(stoppedBand).getByText("Stopped failure")).toBeTruthy();
		// The first card is selected, so keys work at once.
		expect(selectedRow()?.dataset.entry).toBe("5301");
	});

	it("shows only the keys the focused card accepts", async () => {
		const board = makeBoard({
			entries: [
				asEntry(itemFixture("decision", { id: "5401" })),
				asEntry(itemFixture("approval", { id: "5402" })),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Where should receipt photos live?", {
			selector: "h2",
		});
		let keys = footerKeys().join("|");
		expect(keys).toContain("pTake the pick: Keep photos on the phone");
		expect(keys).toContain("1Keep photos on the phone");
		expect(keys).toContain("3Ask later");
		expect(keys).not.toContain("Approve");
		expect(keys).not.toContain("Done");
		press(view.container, "j");
		await view.findByText("Approve the production deploy of receipts", {
			selector: "h2",
		});
		keys = footerKeys().join("|");
		expect(keys).toContain("aApprove");
		expect(keys).toContain("ADeny");
		expect(keys).not.toContain("Take the pick");
	});
});

function asEntryHold(hold: ReturnType<typeof holdFixture>): InboxEntry {
	return { is: "hold", hold };
}

describe("one-key answers and undo", () => {
	it("answers with one key, selects the next card and sends after the undo window", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("decision", {
						id: "5501",
						ask: { ask: "First decision" },
					}),
				),
				asEntry(
					itemFixture("decision", {
						id: "5502",
						ask: { ask: "Second decision" },
					}),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("First decision", { selector: "h2" });
		press(view.container, "p");
		// The row leaves at once and the next card is already there.
		expect(
			view.queryByText("First decision", { selector: ".obt-row-title" }),
		).toBeNull();
		expect(card()?.dataset.card).toBe("5502");
		expect(
			view.getByRole("status", { name: "" }).textContent ?? "",
		).toBeDefined();
		expect(document.querySelector(".obt-undo")?.textContent).toContain(
			"Keep photos on the phone (the filer's pick)",
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toEqual([]);
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			id: "5501",
			action: "pick",
			option: 0,
		});
		expect(document.querySelector(".obt-undo")).toBeNull();
	});

	it("takes an answer back with u, then answers again", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("decision", { id: "5601", ask: { ask: "Undo me" } }),
				),
				asEntry(itemFixture("decision", { id: "5602", ask: { ask: "Other" } })),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Undo me", { selector: "h2" });
		press(view.container, "2");
		expect(card()?.dataset.card).toBe("5602");
		press(view.container, "u");
		expect(card()?.dataset.card).toBe("5601");
		expect(document.querySelector(".obt-undo")).toBeNull();
		await passUndo();
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toEqual([]);
		press(view.container, "3");
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			id: "5601",
			option: 2,
		});
	});

	it("answers a whole queue key by key, each once, with its own client id", async () => {
		const entries = [5701, 5702, 5703, 5704].map((id) =>
			asEntry(
				itemFixture("decision", {
					id: String(id),
					createdAt: now - id,
					ask: { ask: `Decision ${id}` },
				}),
			),
		);
		const board = makeBoard({ entries });
		const view = mountPanel(board, "inbox");
		await view.findByText("Decision 5701", { selector: "h2" });
		pressAll(view.container, "p 2 p 1");
		expect(view.getByText("Nothing waits on you")).toBeTruthy();
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(4),
		);
		const calls = callsOf(view.inspection.rpcCalls, "inbox.answer");
		expect(calls.map((call) => [call.id, call.option])).toEqual([
			["5701", 0],
			["5702", 1],
			["5703", 0],
			["5704", 0],
		]);
		expect(new Set(calls.map((call) => call.clientId)).size).toBe(4);
		await waitFor(() =>
			expect(view.getByText("Nothing waits on you")).toBeTruthy(),
		);
	});

	it("sends a held answer at once when the page is hidden", async () => {
		const board = makeBoard({
			entries: [asEntry(itemFixture("review", { id: "5751" }))],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Review the receipt view", { selector: "h2" });
		press(view.container, "l");
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			action: "looks_good",
		});
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "visible",
		});
	});

	it("puts the card back with the server's words when a send fails", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("decision", { id: "5801", ask: { ask: "Will fail" } }),
				),
			],
		});
		board.state.failAnswer = "steps[0].where must name a place";
		const view = mountPanel(board, "inbox");
		await view.findByText("Will fail", { selector: "h2" });
		press(view.container, "p");
		await passUndo();
		const alert = await view.findByRole("alert");
		expect(alert.textContent).toContain(
			"Couldn't send: steps[0].where must name a place",
		);
		expect(card()?.dataset.card).toBe("5801");
	});

	it("sends the same answer again with the same client id after a failed send", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("decision", { id: "5802", ask: { ask: "Times out" } }),
				),
			],
		});
		board.state.failAnswer = "bb's RPC timed out";
		const view = mountPanel(board, "inbox");
		await view.findByText("Times out", { selector: "h2" });
		press(view.container, "p");
		await passUndo();
		await view.findByRole("alert");
		board.state.failAnswer = null;
		press(view.container, "p");
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(2),
		);
		const [first, again] = callsOf(
			view.inspection.rpcCalls,
			"inbox.answer",
		) as {
			clientId: string;
		}[];
		expect(again!.clientId).toBe(first!.clientId);
	});
});

describe("answers by kind", () => {
	const answerWith = async (
		kind: (typeof ITEM_KINDS)[number],
		keys: string,
		overrides = {},
	) => {
		const item = itemFixture(kind, { id: "5901", ...overrides });
		const board = makeBoard({ entries: [asEntry(item)] });
		const view = mountPanel(board, "inbox");
		await view.findByText(item.ask.ask, { selector: "h2" });
		pressAll(view.container, keys);
		await passUndo();
		return view;
	};

	it.each([
		["approval", "a", "approve"],
		["approval", "A", "deny"],
		["review", "l", "looks_good"],
		["failed", "t", "retry"],
		["blocked", "e", "agent"],
		["blocked", "d", "done"],
		["secret", "d", "secret_added"],
	] as const)("%s: %s answers %s", async (kind, key, action) => {
		const view = await answerWith(kind, key);
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			id: "5901",
			action,
		});
	});

	it("keeps Done locked until the output is pasted", async () => {
		const item = itemFixture("action", { id: "6001" });
		const board = makeBoard({ entries: [asEntry(item)] });
		const view = mountPanel(board, "inbox");
		await view.findByText(item.ask.ask, { selector: "h2" });
		expect(footerKeys().join("|")).toContain("dDone (paste the output)");
		press(view.container, "d");
		const box = view.getByLabelText("Paste the output");
		const done = view.getByRole("button", { name: /^Done/ });
		expect((done as HTMLButtonElement).disabled).toBe(true);
		await passUndo();
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toEqual([]);
		fireEvent.change(box, { target: { value: '"token-123"' } });
		expect((done as HTMLButtonElement).disabled).toBe(false);
		fireEvent.keyDown(box, { key: "Enter", metaKey: true });
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			action: "done",
			text: '"token-123"',
		});
	});

	it("keeps Looks good locked on a review that needs output", async () => {
		const item = itemFixture("review", {
			id: "6011",
			ask: { needsOutput: true },
		});
		const board = makeBoard({ entries: [asEntry(item)] });
		const view = mountPanel(board, "inbox");
		await view.findByText(item.ask.ask, { selector: "h2" });
		press(view.container, "l");
		const box = view.getByLabelText("Paste the output");
		const send = view.getByRole("button", { name: /^Looks good/ });
		expect((send as HTMLButtonElement).disabled).toBe(true);
		await passUndo();
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toEqual([]);
		fireEvent.change(box, { target: { value: "preview is up" } });
		fireEvent.keyDown(box, { key: "Enter", metaKey: true });
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			action: "looks_good",
			text: "preview is up",
		});
	});

	it("shows who acts next, above the steps and the buttons", async () => {
		const item = itemFixture("action", { id: "6021" });
		const board = makeBoard({ entries: [asEntry(item)] });
		const view = mountPanel(board, "inbox");
		await view.findByText(item.ask.ask, { selector: "h2" });
		const card = view.container.querySelector('[data-card="6021"]')!;
		const next = card.querySelector('[data-next="you"]')!;
		expect(next.textContent).toBe(
			`Next: you. Your answer goes to LIN orchestrator in ${item.target}.`,
		);
		const steps = card.querySelector(".obt-steps")!;
		const buttons = card.querySelector(".obt-card-actions")!;
		const before = (a: Element, b: Element) =>
			!!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
		expect(before(next, steps)).toBe(true);
		expect(before(steps, buttons)).toBe(true);
	});

	it("shows numbered steps with copy, and c copies the focused step then moves on", async () => {
		const item = itemFixture("action", { id: "6101" });
		const board = makeBoard({ entries: [asEntry(item)] });
		const view = mountPanel(board, "inbox");
		await view.findByText(item.ask.ask, { selector: "h2" });
		const steps = view.getByRole("region", { name: "Steps" });
		expect(within(steps).getAllByRole("listitem")).toHaveLength(2);
		expect(
			within(steps).getByRole("button", { name: "Copy Name" }),
		).toBeTruthy();
		expect(
			within(steps).getByRole("button", { name: "Copy command" }),
		).toBeTruthy();
		expect(view.getByText("Agents won't run this. You do.")).toBeTruthy();
		press(view.container, "c");
		await waitFor(() =>
			expect(view.inspection.experimental_clipboardWrites).toHaveLength(1),
		);
		expect(view.inspection.experimental_clipboardWrites[0]?.text).toBe(
			"_acme.receipts\ntoken-123",
		);
		press(view.container, "c");
		await waitFor(() =>
			expect(view.inspection.experimental_clipboardWrites).toHaveLength(2),
		);
		expect(view.inspection.experimental_clipboardWrites[1]?.text).toBe(
			"dig +short TXT _acme.receipts.example.com",
		);
	});

	it("replies in words with r and dismisses with a reason with x", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("question", { id: "6201", ask: { ask: "Words please" } }),
				),
				asEntry(
					itemFixture("question", {
						id: "6202",
						createdAt: now - 7200_000,
						ask: { ask: "Dismiss me" },
					}),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Words please", { selector: "h2" });
		press(view.container, "r");
		const reply = view.getByLabelText("Reply in words");
		fireEvent.change(reply, { target: { value: "Use the team account" } });
		fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
		await view.findByText("Dismiss me", { selector: "h2" });
		press(view.container, "x");
		const why = view.getByLabelText("Why dismiss it?");
		fireEvent.change(why, { target: { value: "Not needed" } });
		fireEvent.keyDown(why, { key: "Enter", metaKey: true });
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.dismiss")).toHaveLength(
				1,
			),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			id: "6201",
			action: "text",
			text: "Use the team account",
		});
		expect(callsOf(view.inspection.rpcCalls, "inbox.dismiss")[0]).toMatchObject(
			{ id: "6202", reason: "Not needed" },
		);
	});

	it("answers a held task (review) from the Inbox", async () => {
		const hold = holdFixture();
		const board = makeBoard({ entries: [{ is: "hold", hold }] });
		const view = mountPanel(board, "inbox");
		await view.findByText(hold.task.title, { selector: "h2" });
		press(view.container, "l");
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			id: hold.task.id,
			action: "looks_good",
		});
	});

	it("fills in secrets with n in the card, and b asks the thread instead", async () => {
		const board = makeBoard({
			entries: [asEntry(itemFixture("secret", { id: "6301" }))],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Add the receipts API key", { selector: "h2" });
		press(view.container, "n");
		await view.findByLabelText("RECEIPTS_TOKEN");
		expect(callsOf(view.inspection.rpcCalls, "inbox.openSecretInput")).toEqual([
			{ id: "6301" },
		]);
		view.getByRole("button", { name: "Cancel" }).click();
		await view.findByText("Closed the input. Nothing was written.");
		press(view.container, "b");
		await view.findByText("Asked the thread to open bb's secret form");
		expect(callsOf(view.inspection.rpcCalls, "inbox.requestSecret")).toEqual([
			{ id: "6301" },
		]);
	});
});

describe("snooze", () => {
	it("snoozes to 9:00 with s, until it changes with S, and s brings a snoozed card back", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("question", {
						id: "6401",
						ask: { ask: "Snooze to nine" },
					}),
				),
				asEntry(
					itemFixture("question", {
						id: "6402",
						createdAt: now - 7200_000,
						ask: { ask: "Snooze until change" },
					}),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Snooze to nine", { selector: "h2" });
		press(view.container, "s");
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.snooze")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.snooze")[0]).toEqual({
			id: "6401",
			until: tomorrowAtNine(Date.now()),
		});
		// Snoozing moves on to the next card, like an answer.
		expect(card()?.dataset.card).toBe("6402");
		await waitFor(() =>
			expect(view.getByRole("region", { name: "Snoozed" })).toBeTruthy(),
		);
		press(view.container, "S");
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.snooze")).toHaveLength(2),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.snooze")[1]).toEqual({
			id: "6402",
			until: "change",
		});
		await waitFor(() =>
			expect(
				within(view.getByRole("region", { name: "Snoozed" })).getAllByRole(
					"listitem",
				),
			).toHaveLength(2),
		);
		expect(footerKeys().join("|")).toContain("sUnsnooze");
		press(view.container, "s");
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.unsnooze")).toHaveLength(
				1,
			),
		);
	});
});

describe("answered items and delivery", () => {
	it("shows delivery state and sends a failed delivery again", async () => {
		const failed = itemFixture("decision", {
			id: "6501",
			ask: { ask: "Delivery failed one" },
			status: {
				is: "with_agent",
				answer: answerFixture({ messageId: "7001" }),
				delivery: {
					status: "failed",
					thread: orchestrator,
					at: now,
					error: "thread is archived",
				},
				claimedUntil: null,
			},
		});
		const delivered = itemFixture("question", {
			id: "6502",
			createdAt: now - 7200_000,
			updatedAt: now - 7200_000,
			ask: { ask: "Delivered one" },
			status: {
				is: "with_agent",
				answer: answerFixture({ messageId: "7002", text: "Team account" }),
				delivery: {
					status: "started",
					thread: orchestrator,
					at: now,
					error: null,
				},
				claimedUntil: null,
			},
		});
		const board = makeBoard({
			answered: [asEntry(failed), asEntry(delivered)],
		});
		const view = mountPanel(board, "answered");
		await view.findByText("Delivery failed one", { selector: "h2" });
		expect(
			view.getByText(`Couldn't deliver to ${orchestrator}: thread is archived`),
		).toBeTruthy();
		expect(view.getByText("Not delivered", { exact: false })).toBeTruthy();
		press(view.container, "R");
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.redeliver")).toEqual([
				{ replyId: "7001" },
			]),
		);
		await view.findByText(`Started a turn to ${orchestrator}`);
		press(view.container, "j");
		await view.findByText("Delivered one", { selector: "h2" });
		expect(view.queryByRole("button", { name: /Send again/ })).toBeNull();
	});
});

describe("task list", () => {
	it("shows every task status in the list and in the board columns", async () => {
		const tasks = STATUSES.map((status, index) =>
			taskFixture(index + 1, { status }),
		);
		const board = makeBoard({ tasks });
		const view = mountPanel(board, "tasks/all");
		fireEvent.click(await view.findByRole("button", { name: "All" }));
		for (const status of STATUSES) {
			const label =
				status.is === "held"
					? `Held: ${status.hold.kind}`
					: STATUS_LABELS[status.is];
			await waitFor(() =>
				expect(
					document.querySelector(`[data-status="${status.is}"]`)?.textContent,
				).toBe(label),
			);
		}
		cleanup();
		const boardView = mountPanel(board, "tasks/all/board");
		fireEvent.click(await boardView.findByRole("button", { name: "All" }));
		const columns = await boardView.findAllByRole("region");
		const names = columns.map((column) => column.getAttribute("aria-label"));
		expect(names).toEqual([
			"Needs you",
			"Waiting",
			"Working",
			"Not running",
			"Done",
			"Failed",
			"Cancelled",
		]);
		expect(
			within(boardView.getByRole("region", { name: "Needs you" })).getAllByRole(
				"button",
			),
		).toHaveLength(2);
	});

	it("moves with j/k, opens with enter, opens the bb thread with o, switches view with v, filters with /", async () => {
		const board = makeBoard({
			tasks: [1, 2, 3].map((n) =>
				taskFixture(n, { status: { is: "working" } }),
			),
		});
		const view = mountPanel(board, "tasks/proj_lin");
		await view.findByText("Task number 1");
		press(view.container, "j");
		expect(
			document
				.querySelector(".obt-task-row[aria-current='true']")
				?.getAttribute("data-task"),
		).toBe("LIN-2");
		press(view.container, "Enter");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			method: "toPluginPanel",
			options: { subPath: "task/LIN-2" },
		});
		press(view.container, "o");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			method: "toThread",
			threadId: "thr_w2",
		});
		press(view.container, "v");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			options: { subPath: "tasks/proj_lin/board" },
		});
		press(view.container, "/");
		const filter = view.getByLabelText("Filter tasks");
		expect(document.activeElement).toBe(filter);
		fireEvent.change(filter, { target: { value: "number 3" } });
		await waitFor(() =>
			expect(document.querySelectorAll(".obt-task-row")).toHaveLength(1),
		);
	});
});

describe("task page", () => {
	it("shows the thread, summary, prompt, threads, needs, labels and reactions; m messages and X cancels", async () => {
		const task = taskFixture(7, {
			status: STATUSES[0],
			needs: [
				{
					is: "item",
					id: "5100",
					ask: "Where should receipt photos live?",
					status: "waiting",
				},
			],
			threads: [
				{
					thread: worker,
					as: "worker",
					title: "LIN-7: worker",
					glyph: "working",
				},
			],
		});
		const board = makeBoard({ tasks: [task] });
		const view = mountPanel(board, "task/LIN-7");
		await view.findByRole("heading", { name: "Task number 7" });
		expect(
			view.getByText("Waiting on the photo decision; the view is built."),
		).toBeTruthy();
		expect(view.getAllByText("Started a worker on the view.").length).toBe(2);
		expect(view.getByText("created the task", { exact: false })).toBeTruthy();
		expect(view.getAllByText("area").length).toBeGreaterThan(0);
		expect(view.getByRole("button", { name: "👀 1" })).toBeTruthy();
		expect(view.getByText("LIN-7: worker")).toBeTruthy();
		expect(view.getByText("Where should receipt photos live?")).toBeTruthy();
		expect(view.queryByText("Build the receipt view with photos.")).toBeNull();
		press(view.container, "p");
		expect(view.getByText("Build the receipt view with photos.")).toBeTruthy();
		press(view.container, "m");
		const message = view.getByLabelText("Message to LIN-7's owner");
		fireEvent.change(message, { target: { value: "Use the phone for now" } });
		fireEvent.keyDown(message, { key: "Enter", metaKey: true });
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "tasks.message")).toHaveLength(
				1,
			),
		);
		expect(callsOf(view.inspection.rpcCalls, "tasks.message")[0]).toMatchObject(
			{ id: task.id, text: "Use the phone for now" },
		);
		press(view.container, "X");
		const why = view.getByLabelText("Cancel LIN-7? Say why");
		fireEvent.change(why, { target: { value: "Superseded" } });
		fireEvent.click(view.getByRole("button", { name: /^Cancel task/ }));
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "tasks.cancel")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "tasks.cancel")[0]).toMatchObject({
			id: task.id,
			reason: "Superseded",
		});
	});

	it("answers its open items in place", async () => {
		const item = itemFixture("decision", { id: "6601" });
		const task = taskFixture(7, { status: STATUSES[0] });
		const board = makeBoard({ tasks: [task] });
		board.state.detail = detailFixture(task, { items: [item] });
		const view = mountPanel(board, "task/LIN-7");
		const region = await view.findByRole("region", { name: "Waiting on you" });
		fireEvent.click(
			within(region).getByRole("button", { name: /Upload to the new bucket/ }),
		);
		await passUndo();
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")[0]).toMatchObject({
			id: "6601",
			option: 1,
		});
	});

	it("shows key, status and owner as chips, and OB plumbing only under Details", async () => {
		const bra2 = bra2Fixture();
		const board = makeBoard({ tasks: [bra2.task] });
		board.state.detail = bra2.detail;
		board.state.threads["tasks/bra"] = [bra2.root];
		const view = mountPanel(board, "task/BRA-2");
		await view.findByText("area");
		const head = view.container.querySelector(".obt-task-head")!;
		const chips = [...head.querySelectorAll(".obt-meta > *")].map(
			(chip) => chip.textContent,
		);
		expect(chips).toEqual(["BRA-2", "Waiting on you", "BRA orchestrator"]);
		const details = head.querySelector("details")!;
		expect(details.open).toBe(false);
		for (const text of [
			"OB state",
			"board.task",
			"thread.thr_orchbra001",
			"mig.id",
			"bb.origin",
		]) {
			expect(details.textContent).toContain(text);
			const outside = head.textContent!.replace(details.textContent!, "");
			expect(outside).not.toContain(text);
		}
		// Timeline replies drop their plumbing too; the person's label stays.
		const reply = view.container.querySelector('[data-reply="6200"]')!;
		expect(reply.textContent).toContain("area");
		expect(reply.textContent).not.toContain("delivery.thread");
	});
});

describe("Board page", () => {
	it("lists channels and opens one with enter", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "board");
		await view.findByText("bb/orders");
		pressAll(view.container, "j Enter");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			options: { subPath: "board/tasks/lin" },
		});
	});

	it("shows a channel's threads with OB state, labels and reply counts", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "board/tasks/lin");
		const row = await view.findByRole("button", { name: /Receipt view/ });
		expect(row.textContent).toContain("ready");
		expect(row.textContent).toContain("1 replies");
		// The worker link is OB plumbing: rows leave it out.
		expect(row.textContent).not.toContain("thread.thr_worker00001");
		press(view.container, "Enter");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			options: { subPath: "board/thread/5007" },
		});
	});

	it("keeps plumbing labels under a collapsed Details in a thread", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "board/thread/5007");
		await view.findByText("Started a worker.");
		const root = view.container.querySelector('[data-message="5007"]')!;
		const details = root.querySelector("details")!;
		expect(details.open).toBe(false);
		expect(details.textContent).toContain("thread.thr_worker00001");
		expect(details.textContent).toContain("board.number");
		// Outside Details, only labels a person set show as chips.
		const chips = [...root.querySelectorAll(".obt-label-chip")].filter(
			(chip) => !chip.closest("details"),
		);
		expect(chips).toEqual([]);
	});

	it("replies, reacts and labels on a thread, as the user", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "board/thread/5007");
		await view.findByText("Started a worker.");
		press(view.container, "r");
		const reply = view.getByLabelText("Reply to #5007 as you");
		fireEvent.change(reply, { target: { value: "Looks right" } });
		fireEvent.keyDown(reply, { key: "Enter", metaKey: true });
		await view.findByText("Looks right");
		expect(callsOf(view.inspection.rpcCalls, "board.reply")[0]).toMatchObject({
			re: "5007",
			text: "Looks right",
		});
		press(view.container, "j");
		press(view.container, "e");
		press(view.container, "1");
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "board.react")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "board.react")[0]).toEqual({
			id: "6100",
			emoji: "👍",
			on: true,
		});
		await view.findByRole("button", { name: "👍 1, yours" });
		press(view.container, "k");
		press(view.container, "l");
		const labels = view.getByLabelText("Labels");
		fireEvent.change(labels, { target: { value: "area=ui -stale" } });
		fireEvent.keyDown(labels, { key: "Enter", metaKey: true });
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "board.label")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "board.label")[0]).toEqual({
			id: "5007",
			set: { area: "ui" },
			unset: ["stale"],
		});
		await view.findByText("Labels saved on #5007");
	});

	it("links a task root to its task page", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "board/thread/5007");
		fireEvent.click(await view.findByRole("button", { name: /Open the task/ }));
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			options: { subPath: "task/5007" },
		});
	});
});

describe("live state and keys", () => {
	it("refetches what is on screen on a changed event and shows a banner when not live", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("question", { id: "6701", ask: { ask: "Live one" } }),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Live one", { selector: "h2" });
		expect(view.container.querySelector("[data-live]")).toBeNull();
		const before = callsOf(view.inspection.rpcCalls, "inbox.list").length;
		board.state.entries = [
			...board.state.entries,
			asEntry(
				itemFixture("question", { id: "6702", ask: { ask: "Arrived live" } }),
			),
		];
		await view.emitRealtime(CHANGED_CHANNEL, {
			scopes: ["inbox"],
			ids: ["6702"],
			live: "retrying",
			at: now,
		});
		await view.findByText("Arrived live", { selector: ".obt-row-title" });
		expect(
			callsOf(view.inspection.rpcCalls, "inbox.list").length,
		).toBeGreaterThan(before);
		expect(
			view.container.querySelector("[data-live='retrying']")?.textContent,
		).toContain("The board isn't answering");
		// A change to another scope doesn't refetch the inbox.
		const settled = callsOf(view.inspection.rpcCalls, "inbox.list").length;
		await view.emitRealtime(CHANGED_CHANNEL, {
			scopes: ["setup"],
			ids: [],
			live: "live",
			at: now,
		});
		await waitFor(() =>
			expect(view.container.querySelector("[data-live]")).toBeNull(),
		);
		expect(callsOf(view.inspection.rpcCalls, "inbox.list").length).toBe(
			settled,
		);
	});

	it("shows Setup on first run and the unconfigured banner", async () => {
		const board = makeBoard();
		board.state.overview = overviewFixture({
			live: "unconfigured",
			registry: {
				...overviewFixture().registry,
				config: {
					...overviewFixture().registry.config,
					main: null,
					setupDone: false,
				},
			},
		});
		const view = mountPanel(board, "");
		await view.findByRole("heading", { name: "Setup" });
		expect(
			view.container.querySelector("[data-live='unconfigured']"),
		).toBeTruthy();
		await view.findByText(/claude mcp add/);
	});

	it("goes places with g keys and lists every key with ?", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "inbox");
		await view.findByText("Nothing waits on you");
		pressAll(view.container, "g b");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			options: { subPath: "board" },
		});
		pressAll(view.container, "g t");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			options: { subPath: "tasks/all" },
		});
		press(view.container, "?");
		const dialog = await screen.findByRole("dialog", { name: "Keys" });
		for (const key of KEYS)
			expect(within(dialog).getAllByText(key.does).length).toBeGreaterThan(0);
	});

	it("ignores keys while typing in a box", async () => {
		const board = makeBoard({
			entries: [asEntry(itemFixture("question", { id: "6801" }))],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Which account should own the bucket?", {
			selector: "h2",
		});
		press(view.container, "r");
		const box = view.getByLabelText("Reply in words");
		fireEvent.keyDown(box, { key: "x" });
		fireEvent.keyDown(box, { key: "s" });
		expect(view.queryByLabelText("Why dismiss it?")).toBeNull();
		expect(callsOf(view.inspection.rpcCalls, "inbox.snooze")).toEqual([]);
		fireEvent.keyDown(box, { key: "Escape" });
		expect(view.queryByLabelText("Reply in words")).toBeNull();
	});
});

describe("bb chrome: tabs, row badges, nav badge, setup and orders", () => {
	it("shows the thread's task and answers its items in the side panel", async () => {
		const board = makeBoard({
			entries: [asEntry(itemFixture("review", { id: "6901" }))],
		});
		expect(app.tabs.map((tab) => tab.id)).toEqual(["task", "inbox"]);
		const task = renderSlot(
			{ component: TaskTab },
			{ threadId: worker, environment: null },
			{ rpc: board.handlers },
		);
		await task.findByText("Task number 7");
		cleanup();
		const inbox = renderSlot(
			{ component: InboxTab },
			{ threadId: worker, environment: null },
			{ rpc: board.handlers },
		);
		await inbox.findByText("Review the receipt view");
		fireEvent.click(inbox.getByRole("button", { name: /Looks good/ }));
		expect(inbox.container.querySelector(".obt-undo")).toBeTruthy();
		await passUndo();
		await waitFor(() =>
			expect(callsOf(inbox.inspection.rpcCalls, "inbox.answer")).toHaveLength(
				1,
			),
		);
	});

	it("badges thread rows and the nav", async () => {
		const board = makeBoard({ entries: [asEntry(itemFixture("decision"))] });
		const metadata = app.threadRowMetadata[0]!;
		const threads = [{ id: worker }, { id: orchestrator }] as never;
		const Rows = () => {
			const data = metadata.useData!({ threads });
			const Badge = metadata.component;
			return (
				<>
					<div data-testid="worker-row">
						<Badge thread={{ id: worker } as never} data={data} />
					</div>
					<div data-testid="orch-row">
						<Badge thread={{ id: orchestrator } as never} data={data} />
					</div>
				</>
			);
		};
		const rows = renderSlot({ component: Rows }, {}, { rpc: board.handlers });
		await waitFor(() =>
			expect(rows.getByTestId("worker-row").textContent).toBe("LIN-71"),
		);
		expect(rows.getByTestId("orch-row").textContent).toBe("");
		expect(callsOf(rows.inspection.rpcCalls, "tasks.rowBadges")[0]).toEqual({
			threadIds: [orchestrator, worker].sort(),
		});
		cleanup();
		const panel = app.navPanels[0]!;
		const Probe = () => {
			const badge = panel.experimental_useBadge?.();
			return (
				<span data-testid="badge">
					{badge ? `${badge.count} ${badge.tone} ${badge.label}` : "none"}
				</span>
			);
		};
		const view = renderSlot({ component: Probe }, {}, { rpc: board.handlers });
		await waitFor(() =>
			expect(view.getByTestId("badge").textContent).toBe(
				"1 warning 1 waiting on you",
			),
		);
	});

	it("edits the standing orders as a new version after the one shown", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "orders");
		await view.findByText("Ship small PRs.");
		press(view.container, "e");
		const box = view.getByLabelText("New version");
		fireEvent.change(box, {
			target: { value: "Ship small PRs. Ask before deploys." },
		});
		fireEvent.keyDown(box, { key: "Enter", metaKey: true });
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "orders.post")).toHaveLength(1),
		);
		expect(callsOf(view.inspection.rpcCalls, "orders.post")[0]).toMatchObject({
			text: "Ship small PRs. Ask before deploys.",
			after: "900",
		});
	});

	it("runs provisioning, the switches and a dry-run import from Setup", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "setup");
		fireEvent.click(
			await view.findByRole("button", { name: "Provision the board" }),
		);
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "setup.provision")).toHaveLength(
				1,
			),
		);
		fireEvent.click(view.getByRole("switch", { name: "Channel rules" }));
		await waitFor(() =>
			expect(callsOf(view.inspection.rpcCalls, "setup.switch")).toEqual([
				{ rules: true },
			]),
		);
		fireEvent.click(view.getByRole("button", { name: "Dry run" }));
		await view.findByText("Reconciled: no differences");
		expect(callsOf(view.inspection.rpcCalls, "setup.import")[0]).toEqual({
			dryRun: true,
			board: "bb-scratch",
		});
	});
});

describe("focus and key safety", () => {
	const keyRoot = (view: { container: HTMLElement }) =>
		view.container.querySelector<HTMLElement>("[data-keyroot]")!;

	it("keeps focus in the page after a reply is sent from the box", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("question", { id: "6201", ask: { ask: "Words please" } }),
				),
				asEntry(
					itemFixture("question", {
						id: "6202",
						createdAt: now - 7200_000,
						ask: { ask: "Second" },
					}),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Words please", { selector: "h2" });
		keyRoot(view).focus();
		press(view.container, "r");
		const reply = view.getByLabelText("Reply in words");
		fireEvent.change(reply, { target: { value: "Use the team account" } });
		await act(async () => {
			fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
		});
		await act(() => vi.advanceTimersByTimeAsync(50));
		expect(keyRoot(view).contains(document.activeElement)).toBe(true);
	});

	it("takes focus back when an answer removes the row the user clicked", async () => {
		const board = makeBoard({
			entries: [
				asEntry(itemFixture("approval", { id: "6401", ask: { ask: "First" } })),
				asEntry(
					itemFixture("approval", {
						id: "6402",
						createdAt: now - 7200_000,
						ask: { ask: "Second" },
					}),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("First", { selector: "h2" });
		const row = view.container.querySelector<HTMLElement>(
			".obt-inbox-row[data-entry='6401']",
		)!;
		row.focus();
		fireEvent.click(row);
		await act(async () => {
			fireEvent.keyDown(row, { key: "a" });
		});
		await act(() => vi.advanceTimersByTimeAsync(50));
		expect(row.isConnected).toBe(false);
		expect(keyRoot(view).contains(document.activeElement)).toBe(true);
		// u still reaches the page and brings the answer back.
		press(view.container, "u");
		await view.findByText("First", { selector: "h2" });
	});

	it("ignores page keys while the keys overlay is open", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("approval", { id: "6301", ask: { ask: "Approve me" } }),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Approve me", { selector: "h2" });
		keyRoot(view).focus();
		press(view.container, "?");
		const dialog = await screen.findByRole("dialog");
		await act(async () => {
			fireEvent.keyDown(document.activeElement ?? dialog, { key: "a" });
		});
		expect(document.querySelector(".obt-undo")).toBeNull();
	});

	it("keeps card keys off while the card's box is open", async () => {
		const board = makeBoard({
			entries: [
				asEntry(
					itemFixture("approval", { id: "6501", ask: { ask: "Hold the box" } }),
				),
			],
		});
		const view = mountPanel(board, "inbox");
		await view.findByText("Hold the box", { selector: "h2" });
		keyRoot(view).focus();
		press(view.container, "r");
		const reply = view.getByLabelText("Reply in words");
		fireEvent.change(reply, { target: { value: "half typed" } });
		keyRoot(view).focus();
		press(view.container, "a");
		expect(document.querySelector(".obt-undo")).toBeNull();
		expect(view.getByLabelText("Reply in words")).toHaveProperty(
			"value",
			"half typed",
		);
	});

	it("shows a reply that arrives live on an open thread, though the change names only the reply", async () => {
		const board = makeBoard();
		const view = mountPanel(board, "board/thread/5007");
		await view.findByText("Started a worker.");
		board.state.replies["5007"] = [
			...board.state.replies["5007"]!,
			boardRow("6199", { text: "Arrived live reply" }),
		];
		await view.emitRealtime(CHANGED_CHANNEL, {
			scopes: ["board"],
			ids: ["6199"],
			live: "live",
			at: now,
		});
		await view.findByText("Arrived live reply");
	});

	it("holds task page answers for undo and hides the card meanwhile", async () => {
		const item = itemFixture("decision", { id: "6602" });
		const task = taskFixture(7, { status: STATUSES[0] });
		const board = makeBoard({ tasks: [task] });
		board.state.detail = detailFixture(task, { items: [item] });
		const view = mountPanel(board, "task/LIN-7");
		const region = await view.findByRole("region", {
			name: "Waiting on you",
		});
		fireEvent.click(
			within(region).getByRole("button", { name: /Upload to the new bucket/ }),
		);
		await view.findByText(/Sending/);
		expect(view.queryByRole("region", { name: "Waiting on you" })).toBeNull();
		press(view.container, "u");
		await view.findByRole("region", { name: "Waiting on you" });
		await passUndo();
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toHaveLength(0);
	});
});
