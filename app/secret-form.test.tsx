// @vitest-environment jsdom
// Fill in secrets on a secret item: each state on the row and in the card. The input itself:
// secret-input.test.tsx.
import { cleanup, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clock } from "../lib/clock";
import type { SecretFormState } from "../shared/model";
import { cardKeys } from "../lib/card";
import { timeLeft } from "../components/tasks/secret-form";
import {
	answerFixture,
	asEntry,
	itemFixture,
	makeBoard,
	now,
	secretFormFixture,
	worker,
} from "./test-fixtures";
import { NoopResizeObserver, callsOf, mountPanel, press } from "./test-helpers";

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", NoopResizeObserver);
	vi.useFakeTimers({ shouldAdvanceTime: true, now });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const secretItem = (state: SecretFormState | null, id = "6501") =>
	itemFixture("secret", {
		id,
		secretForm: state ? secretFormFixture(state) : null,
	});


async function mount(state: SecretFormState | null) {
	const board = makeBoard({ entries: [asEntry(secretItem(state))] });
	const view = mountPanel(board, "inbox");
	await view.findByText("Add the receipts API key", { selector: "h2" });
	const card = view.container.querySelector<HTMLElement>("[data-card='6501']")!;
	return { board, view, card };
}

describe("secret form states", () => {
	it("before the first click: says where the values go, and b asks the thread", async () => {
		const { view, card } = await mount(null);
		const panel = card.querySelector("[data-secret-form='none']")!;
		expect(panel.textContent).toContain(
			"Fill in secrets opens a masked input here for RECEIPTS_TOKEN",
		);
		expect(panel.textContent).toContain(
			"Agents, the Inbox and the board never see them",
		);
		expect(
			within(card).queryByRole("button", { name: /Open the form/ }),
		).toBeNull();
		press(view.container, "b");
		await view.findByText("Asked the thread to open bb's secret form");
		expect(callsOf(view.inspection.rpcCalls, "inbox.requestSecret")).toEqual([
			{ id: "6501" },
		]);
		// The refetched item shows the ask.
		await waitFor(() =>
			expect(card.querySelector("[data-secret-form='asking']")).not.toBeNull(),
		);
	});

	it("asking: names the thread and offers Open the form", async () => {
		const { card, view } = await mount("asking");
		const panel = card.querySelector("[data-secret-form='asking']")!;
		expect(panel.textContent).toContain(
			"Asked LIN-7: Receipt view to open bb's secret form",
		);
		expect(panel.textContent).toContain("Its 10 minutes start when it opens");
		within(card).getByRole("button", { name: /Open the form/ });
		expect(
			view.container.querySelector(".obt-inbox-row [data-secret-form='asking']")
				?.textContent,
		).toBe("· Asking the thread");
	});

	it("waiting: the time left counts down on the row and the card, and o opens the thread split", async () => {
		// The countdown's clock moves only when this test moves it.
		let t = now;
		vi.spyOn(clock, "now").mockImplementation(() => t);
		const { card, view } = await mount("waiting");
		const panel = card.querySelector("[data-secret-form='waiting']")!;
		expect(panel.textContent).toContain(
			"bb's secret form is open in LIN-7: Receipt view",
		);
		expect(panel.textContent).toContain("7:20 left");
		expect(panel.textContent).toContain("/Users/ada/src/lumen/.env");
		const tag = view.container.querySelector(
			".obt-inbox-row [data-secret-form='waiting']",
		)!;
		expect(tag.textContent).toBe("· Form open, 7:20 left");
		t += 5_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(panel.textContent).toContain("7:15 left");
		expect(tag.textContent).toBe("· Form open, 7:15 left");
		const open = within(card).getByRole("button", { name: /Open the form/ });
		expect(open.className).toMatch(/primary/);
		press(view.container, "o");
		expect(view.inspection.navigateCalls.at(-1)).toMatchObject({
			method: "toThread",
			threadId: worker,
			options: { split: true },
		});
	});

	it("waiting on a phone: Open the form navigates in place", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: query.includes("max-width: 760px"),
					media: query,
					addEventListener() {},
					removeEventListener() {},
					addListener() {},
					removeListener() {},
				}) as unknown as MediaQueryList,
		);
		const { card, view } = await mount("waiting");
		within(card)
			.getByRole("button", { name: /Open the form/ })
			.click();
		const last = view.inspection.navigateCalls.at(-1) as {
			method: string;
			threadId: string;
			options?: unknown;
		};
		expect(last).toMatchObject({ method: "toThread", threadId: worker });
		expect(last.options).toBeUndefined();
	});

	it("submitted: waits for the write, keeps the item, and has no form to open", async () => {
		const { card, view } = await mount("submitted");
		const panel = card.querySelector("[data-secret-form='submitted']")!;
		expect(panel.textContent).toContain(
			"You submitted the form. bb is writing RECEIPTS_TOKEN to /Users/ada/src/lumen/.env",
		);
		expect(panel.textContent).toContain(
			"The item closes once the thread confirms bb wrote the file",
		);
		expect(
			within(card).queryByRole("button", { name: /Open the form/ }),
		).toBeNull();
		expect(
			view.container.querySelector(
				".obt-inbox-row [data-secret-form='submitted']",
			)?.textContent,
		).toBe("· Confirming the write");
	});

	it("written: stays on the answered item with names, path, machine and time", async () => {
		const item = itemFixture("secret", {
			id: "6501",
			secretForm: secretFormFixture("written"),
			status: {
				is: "with_agent",
				answer: answerFixture({
					action: "secret_added",
					text: "Added in bb secrets.",
				}),
				delivery: null,
				claimedUntil: null,
			},
		});
		const view = mountPanel(
			makeBoard({ answered: [asEntry(item)] }),
			"answered",
		);
		await view.findByText("Add the receipts API key", { selector: "h2" });
		const card =
			view.container.querySelector<HTMLElement>("[data-card='6501']")!;
		const panel = card.querySelector("[data-secret-form='written']")!;
		expect(panel.textContent).toMatch(
			/bb wrote RECEIPTS_TOKEN to \/Users\/ada\/src\/lumen\/\.env on laptop \d\d:\d\d/,
		);
		expect(
			within(card).queryByRole("button", { name: /Open the form/ }),
		).toBeNull();
		expect(
			view.container.querySelector(
				".obt-inbox-row [data-secret-form='written']",
			)?.textContent,
		).toBe("· Written");
	});

	for (const state of [
		"cancelled",
		"expired",
		"failed",
		"unconfirmed",
	] as const)
		it(`${state}: says why, keeps the item, and Fill in secrets opens the input on the same item`, async () => {
			const { card, view } = await mount(state);
			const panel = card.querySelector(`[data-secret-form='${state}']`)!;
			expect(panel.textContent).toContain(
				state === "expired"
					? "The form expired: No one filled it in before it timed out."
					: state === "failed"
						? "bb didn't write the file: The file changed twice while bb wrote it, so bb wrote nothing."
						: state === "unconfirmed"
							? "You submitted the form, but the thread never said whether bb wrote the file."
							: "The form closed: The command that opened it stopped.",
			);
			expect(panel.textContent).toMatch(
				/Fill in secrets opens (it|the form) again on this item/,
			);
			expect(
				within(card).queryByRole("button", { name: /Open the form/ }),
			).toBeNull();
			const fill = within(card).getByRole("button", {
				name: /Fill in secrets/,
			});
			expect(fill.className).toMatch(/primary/);
			fill.click();
			await view.findByLabelText("RECEIPTS_TOKEN");
			expect(callsOf(view.inspection.rpcCalls, "inbox.openSecretInput")).toEqual([
				{ id: "6501" },
			]);
			expect(view.container.querySelectorAll("[data-card]")).toHaveLength(1);
		});
});

describe("secret card keys", () => {
	const keys = (state: SecretFormState | null) =>
		cardKeys(asEntry(secretItem(state))).map(
			(k) => `${k.key}${k.primary ? "*" : ""}:${k.label}`,
		);

	it("puts Open the form first while the form is open, Fill in secrets otherwise", () => {
		expect(keys(null).slice(0, 3)).toEqual([
			"n*:Fill in secrets",
			"b:Use bb's form in the thread",
			"d:Done, it's added",
		]);
		expect(keys("asking").slice(0, 3)).toEqual([
			"o:Open the form",
			"n*:Fill in secrets",
			"d:Done, it's added",
		]);
		expect(keys("waiting").slice(0, 3)).toEqual([
			"o*:Open the form",
			"n:Fill in secrets",
			"d:Done, it's added",
		]);
		for (const state of [
			"submitted",
			"written",
			"cancelled",
			"expired",
			"failed",
			"unconfirmed",
		] as const)
			expect(keys(state).slice(0, 3)).toEqual([
				"n*:Fill in secrets",
				"b:Use bb's form in the thread",
				"d:Done, it's added",
			]);
	});

	it("never offers Open the form for the Inbox input", () => {
		const item = itemFixture("secret", {
			secretForm: secretFormFixture("waiting", { via: "inbox" }),
		});
		expect(cardKeys(asEntry(item)).map((k) => k.key)).not.toContain("o");
	});
});

describe("timeLeft", () => {
	it("reads minutes and seconds, then hours", () => {
		expect(timeLeft(now + 65_000, now)).toBe("1:05 left");
		expect(timeLeft(now - 1, now)).toBe("0:00 left");
		expect(timeLeft(now + 2 * 3600_000 + 5 * 60_000, now)).toBe("2h 5m left");
	});
});
