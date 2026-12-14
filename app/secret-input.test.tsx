// @vitest-environment jsdom
// bb Tasks' masked secret input in the Inbox card. Dummy values only. Values may reach exactly
// one place: the saveSecretInput call. Not another RPC, the URL, storage, navigation or the DOM
// once the input closes.
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clock } from "../lib/clock";
import { asEntry, itemFixture, makeBoard, now } from "./test-fixtures";
import { NoopResizeObserver, callsOf, mountPanel, press } from "./test-helpers";

const VALUE_A = "dummy-PER9-value-aaaa";
const VALUE_B = "dummy-PER9-value-bbbb";

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", NoopResizeObserver);
	vi.useFakeTimers({ shouldAdvanceTime: true, now });
	localStorage.clear();
	sessionStorage.clear();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});


async function mount(over: { overwrite?: boolean } = {}) {
	const item = itemFixture("secret", {
		id: "6601",
		secretOverwrite: over.overwrite ?? false,
		ask: {
			ask: "Add the receipts keys",
			secret: {
				names: ["RECEIPTS_TOKEN", "RECEIPTS_SIGNING_SECRET"],
				writeEnv: null,
				purpose: "Read receipts",
				thread: "thr_worker00001",
			},
		},
	});
	const board = makeBoard({ entries: [asEntry(item)] });
	const view = mountPanel(board, "inbox");
	await view.findByText("Add the receipts keys", { selector: "h2" });
	const card = view.container.querySelector<HTMLElement>("[data-card='6601']")!;
	return { board, view, card };
}

async function open(view: Awaited<ReturnType<typeof mount>>["view"]) {
	press(view.container, "n");
	const a = (await view.findByLabelText("RECEIPTS_TOKEN")) as HTMLInputElement;
	const b = view.getByLabelText("RECEIPTS_SIGNING_SECRET") as HTMLInputElement;
	return { a, b };
}

/** Everything outside the save call that could carry a value. */
function leaks(view: Awaited<ReturnType<typeof mount>>["view"]) {
	const calls = view.inspection.rpcCalls.filter((c) => c.method !== "inbox.saveSecretInput");
	const places = [
		JSON.stringify(calls),
		JSON.stringify(view.inspection.navigateCalls),
		JSON.stringify(view.inspection.sdkCalls),
		JSON.stringify(view.inspection.composer),
		JSON.stringify({ ...localStorage }),
		JSON.stringify({ ...sessionStorage }),
		window.location.href,
		view.container.innerHTML,
		// Inputs hold their value as a property, not an attribute.
		[...view.container.querySelectorAll("input")].map((i) => i.value).join("\n"),
	];
	return places.filter((p) => p.includes(VALUE_A) || p.includes(VALUE_B));
}

describe("the secret input", () => {
	it("opens masked inputs on n, with the path, the machine and a countdown from the click", async () => {
		// The countdown's clock moves only when this test moves it.
		let t = now + 3_000;
		vi.spyOn(clock, "now").mockImplementation(() => t);
		const { view, card } = await mount();
		const { a, b } = await open(view);
		for (const input of [a, b]) {
			expect(input.type).toBe("password");
			expect(input.getAttribute("autocomplete")).toBe("off");
		}
		expect(document.activeElement).toBe(a);
		const form = within(card).getByRole("form", { name: "Secret input" });
		expect(form.textContent).toContain("Goes to /Users/ada/src/lumen/.env on laptop, mode 600");
		expect(form.querySelector(".obt-secret-left")?.textContent).toBe("10:00 left");
		t += 5_000;
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(form.querySelector(".obt-secret-left")?.textContent).toBe("9:55 left");
		// The card's own buttons give way to Cancel and Save.
		expect(within(card).queryByRole("button", { name: /Fill in secrets/ })).toBeNull();
		expect(callsOf(view.inspection.rpcCalls, "inbox.openSecretInput")).toEqual([{ id: "6601" }]);
	});

	it("saves once with the nonce, clears the values and leaves them nowhere else", async () => {
		const { view, board } = await mount();
		const { a, b } = await open(view);
		fireEvent.change(a, { target: { value: VALUE_A } });
		fireEvent.change(b, { target: { value: VALUE_B } });
		view.getByRole("button", { name: "Save" }).click();
		await view.findByText(
			"Saved RECEIPTS_TOKEN, RECEIPTS_SIGNING_SECRET to /Users/ada/src/lumen/.env on laptop",
		);
		const saves = callsOf(view.inspection.rpcCalls, "inbox.saveSecretInput");
		expect(saves).toEqual([
			{
				id: "6601",
				nonce: expect.stringMatching(/^nonce\d{38}$/),
				values: { RECEIPTS_TOKEN: VALUE_A, RECEIPTS_SIGNING_SECRET: VALUE_B },
			},
		]);
		expect(Object.values(board.state.secretSessions)).toEqual(["saved"]);
		expect(view.container.querySelector("input[type='password']")).toBeNull();
		expect(leaks(view)).toEqual([]);
	});

	it("names a value no env reader would read back exactly, before it spends the session", async () => {
		const { view } = await mount();
		const { a, b } = await open(view);
		fireEvent.change(a, { target: { value: `${VALUE_A}$HOME` } });
		fireEvent.change(b, { target: { value: VALUE_B } });
		view.getByRole("button", { name: "Save" }).click();
		const alert = await view.findByText(/^RECEIPTS_TOKEN has a \$ after a backslash or before a letter/);
		expect(alert.textContent).toContain("Use bb's form in the thread for it.");
		expect(alert.textContent).not.toContain(VALUE_A);
		expect(callsOf(view.inspection.rpcCalls, "inbox.saveSecretInput")).toEqual([]);
		// The input stays open with the session unspent: fixing the value and saving works.
		fireEvent.change(a, { target: { value: VALUE_A } });
		view.getByRole("button", { name: "Save" }).click();
		await waitFor(() => expect(callsOf(view.inspection.rpcCalls, "inbox.saveSecretInput")).toHaveLength(1));
	});

	it("asks for empty values before it spends the session", async () => {
		const { view } = await mount();
		const { a } = await open(view);
		fireEvent.change(a, { target: { value: VALUE_A } });
		view.getByRole("button", { name: "Save" }).click();
		await view.findByText("Fill in RECEIPTS_SIGNING_SECRET.");
		expect(callsOf(view.inspection.rpcCalls, "inbox.saveSecretInput")).toEqual([]);
	});

	it("Cancel closes the session, clears the values, and the item opens again", async () => {
		const { view, board, card } = await mount();
		const { a } = await open(view);
		fireEvent.change(a, { target: { value: VALUE_A } });
		view.getByRole("button", { name: "Cancel" }).click();
		await view.findByText("Closed the input. Nothing was written.");
		const [nonce] = Object.keys(board.state.secretSessions);
		expect(callsOf(view.inspection.rpcCalls, "inbox.cancelSecretInput")).toEqual([{ id: "6601", nonce }]);
		await waitFor(() => expect(card.querySelector("[data-secret-form='cancelled']")).not.toBeNull());
		expect(leaks(view)).toEqual([]);
		await open(view);
		expect(callsOf(view.inspection.rpcCalls, "inbox.openSecretInput")).toHaveLength(2);
	});

	it("Escape in a box cancels, and card keys don't fire while typing", async () => {
		const { view } = await mount();
		const { a } = await open(view);
		fireEvent.keyDown(a, { key: "d" });
		expect(callsOf(view.inspection.rpcCalls, "inbox.answer")).toEqual([]);
		fireEvent.keyDown(a, { key: "Escape" });
		await view.findByText("Closed the input. Nothing was written.");
		expect(callsOf(view.inspection.rpcCalls, "inbox.cancelSecretInput")).toHaveLength(1);
	});

	it("expires 10 minutes after the click, clears the values, and opens again", async () => {
		const { view } = await mount();
		const { a } = await open(view);
		fireEvent.change(a, { target: { value: VALUE_A } });
		await act(() => vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000));
		await view.findByText("The input expired. Nothing was written.");
		expect(view.container.querySelector("input[type='password']")).toBeNull();
		expect(leaks(view)).toEqual([]);
		view.getByRole("button", { name: "Open again" }).click();
		await view.findByLabelText("RECEIPTS_TOKEN");
		expect(callsOf(view.inspection.rpcCalls, "inbox.openSecretInput")).toHaveLength(2);
	});

	it("cancels the session when the panel goes away", async () => {
		const { view } = await mount();
		const { a } = await open(view);
		fireEvent.change(a, { target: { value: VALUE_A } });
		view.unmount();
		await waitFor(() => expect(callsOf(view.inspection.rpcCalls, "inbox.cancelSecretInput")).toHaveLength(1));
		expect(leaks(view)).toEqual([]);
	});

	it("shows a refusal in the card and keeps the item", async () => {
		const { view, board, card } = await mount();
		board.state.secretInput = {
			refuse: "/Users/ada/src/lumen/.env is a symlink. bb Tasks never writes through one.",
		};
		press(view.container, "n");
		await view.findByText("/Users/ada/src/lumen/.env is a symlink. bb Tasks never writes through one.");
		expect(within(card).getByRole("alert").textContent).toContain("symlink");
		view.getByRole("button", { name: "Close" }).click();
		await waitFor(() => expect(within(card).getByRole("button", { name: /Fill in secrets/ })).toBeTruthy());
	});

	it("shows a failed save, with the values gone and Open again", async () => {
		const { view, board } = await mount();
		board.state.saveError = "/Users/ada/src/lumen/.env changed while bb Tasks wrote it. Nothing was written. Try again.";
		const { a, b } = await open(view);
		fireEvent.change(a, { target: { value: VALUE_A } });
		fireEvent.change(b, { target: { value: VALUE_B } });
		view.getByRole("button", { name: "Save" }).click();
		await view.findByText(/changed while bb Tasks wrote it/);
		expect(view.container.querySelector("input[type='password']")).toBeNull();
		expect(leaks(view)).toEqual([]);
		view.getByRole("button", { name: "Open again" }).click();
		await view.findByLabelText("RECEIPTS_TOKEN");
	});

	it("falls back to bb's form in the thread when the server says so", async () => {
		const { view, board, card } = await mount();
		board.state.secretInput = "thread";
		press(view.container, "n");
		await view.findByText(/bb's form opens there instead/);
		await waitFor(() => expect(card.querySelector("[data-secret-form='asking']")).not.toBeNull());
		expect(view.container.querySelector("input[type='password']")).toBeNull();
	});

	it("says before Save which values it will replace, and says nothing when it replaces none", async () => {
		const { view, card, board } = await mount({ overwrite: true });
		board.state.secretPresent = ["RECEIPTS_TOKEN"];
		expect(card.textContent).toContain("The item lets it replace those names");
		await open(view);
		const form = within(card).getByRole("form", { name: "Secret input" });
		expect(form.textContent).toContain("Save replaces the value the file has for RECEIPTS_TOKEN.");
		view.getByRole("button", { name: "Cancel" }).click();
		await view.findByText("Closed the input. Nothing was written.");
		board.state.secretPresent = [];
		await open(view);
		expect(card.querySelector("[data-replaces]")).toBeNull();
	});
});
