// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BRA_DESCRIPTION,
	BRA_DIR,
	MAIN_HOST,
	asEntry,
	braMaterials,
	detailFixture,
	holdFixture,
	itemFixture,
	makeBoard,
	now,
	taskFixture,
	STATUSES,
} from "../../app/test-fixtures";
import { NoopResizeObserver, mountPanel } from "../../app/test-helpers";
import { evidenceNotes, parseCsv, sizeText, whereText } from "./materials";

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", NoopResizeObserver);
	vi.useFakeTimers({ shouldAdvanceTime: true, now });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const DRAFT = "# Northwind\n\nSection 2.3 savings, rewritten.";

function braBoard() {
	const task = taskFixture(2, { key: "BRA-2", title: "Northwind case study", status: STATUSES[0] });
	const board = makeBoard({ tasks: [task] });
	board.state.detail = detailFixture(task, { description: BRA_DESCRIPTION, materials: braMaterials() });
	return { board, task };
}

describe("Materials on the task page (BRA-2)", () => {
	it("lists both files on main and the attachments, and opens the draft in bb's preview", async () => {
		const { board } = braBoard();
		const view = mountPanel(board, "task/BRA-2", {
			filePreview: (target) =>
				target.kind === "host" && target.path.endsWith("Northwind.md")
					? { content: DRAFT, url: "https://bb.test/raw/draft.md" }
					: null,
		});
		const section = await view.findByRole("region", { name: "Materials" });
		const rows = within(section).getAllByRole("button");
		expect(rows.map((row) => row.getAttribute("data-material"))).toEqual([
			"Northwind.md",
			"Northwind - sources.md",
			"savings-chart.png",
			"Contoso offer.pdf",
		]);
		expect(within(section).getAllByText("on main · Description")).toHaveLength(2);
		expect(within(section).getByText("on the board · 47 KB · Outcome: build")).toBeTruthy();

		fireEvent.click(rows[0]!);
		const sheet = await screen.findByRole("dialog", { name: "Northwind.md" });
		const preview = within(sheet).getByTestId("bb-file-preview");
		expect(preview.getAttribute("data-path")).toBe(`${BRA_DIR}/Northwind.md`);
		expect(within(sheet).getByTestId("bb-markdown").textContent).toContain("Section 2.3 savings");
		fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("shows an attached image through the plugin's route and downloads anything else", async () => {
		const { board } = braBoard();
		const view = mountPanel(board, "task/BRA-2");
		const section = await view.findByRole("region", { name: "Materials" });
		fireEvent.click(within(section).getByRole("button", { name: /savings-chart\.png/ }));
		const image = await screen.findByRole("dialog", { name: "savings-chart.png" });
		expect(within(image).getByRole("img").getAttribute("src")).toBe(
			"/api/v1/plugins/board-tasks/http/attachment?on=5202&id=att_chart",
		);
		const download = within(image).getByRole("link", { name: /Download/ });
		expect(download.getAttribute("href")).toBe(
			"/api/v1/plugins/board-tasks/http/attachment?on=5202&id=att_chart&download=1",
		);
		fireEvent.keyDown(image, { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

		fireEvent.click(within(section).getByRole("button", { name: /Contoso offer\.pdf/ }));
		const pdf = await screen.findByRole("dialog", { name: "Contoso offer.pdf" });
		expect(within(pdf).getByText(/Download it to open it on this device/)).toBeTruthy();
	});

	it("hides the section when the task points at nothing", async () => {
		const task = taskFixture(7, { status: STATUSES[0] });
		const board = makeBoard({ tasks: [task] });
		const view = mountPanel(board, "task/LIN-7");
		await view.findByRole("heading", { name: "Task number 7" });
		expect(view.queryByRole("region", { name: "Materials" })).toBeNull();
	});
});

describe("Materials on inbox cards", () => {
	it("shows an item's files on its card and opens a link with bb's URL preference", async () => {
		const item = itemFixture("review", {
			id: "5140",
			materials: [
				braMaterials()[0]!,
				{
					key: "url:https://preview.example/receipts",
					name: "Preview",
					label: null,
					from: "Evidence",
					open: { is: "url", url: "https://preview.example/receipts" },
					view: "other",
				},
			],
		});
		const board = makeBoard({ entries: [asEntry(item)] });
		const view = mountPanel(board, "inbox");
		const section = await view.findByRole("region", { name: "Materials" });
		fireEvent.click(within(section).getByRole("button", { name: /Preview/ }));
		expect(view.inspection.navigateCalls).toContainEqual({ method: "openUrl", url: "https://preview.example/receipts" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says so on a review item with nothing to open", async () => {
		const board = makeBoard({ entries: [asEntry(itemFixture("review", { id: "5141" }))] });
		const view = mountPanel(board, "inbox");
		const section = await view.findByRole("region", { name: "Materials" });
		expect(within(section).getByText(/Nothing to open yet/)).toBeTruthy();
	});

	it("keeps a decision card without materials free of the section", async () => {
		const board = makeBoard({ entries: [asEntry(itemFixture("decision", { id: "5142" }))] });
		const view = mountPanel(board, "inbox");
		await view.findByText("Where should receipt photos live?", { selector: "h2" });
		expect(view.queryByRole("region", { name: "Materials" })).toBeNull();
	});

	it("loads a held task's materials from its thread", async () => {
		const hold = holdFixture();
		const board = makeBoard({ entries: [{ is: "hold", hold }] });
		board.state.materials[hold.task.id] = braMaterials().slice(0, 1);
		const view = mountPanel(board, "inbox");
		const section = await view.findByRole("region", { name: "Materials" });
		expect(within(section).getByText("Northwind.md")).toBeTruthy();
	});

	it("marks a file on a machine bb doesn't know", async () => {
		const [draft] = braMaterials();
		const lost = {
			...draft!,
			open: {
				is: "host" as const,
				path: `${BRA_DIR}/Northwind.md`,
				machine: { hostId: null, name: "studio", via: "explicit" as const },
			},
		};
		expect(whereText(lost)).toBe("on studio (bb has no machine by that name) · Description");
		const board = makeBoard({ entries: [asEntry(itemFixture("review", { id: "5143", materials: [lost] }))] });
		const view = mountPanel(board, "inbox");
		const section = await view.findByRole("region", { name: "Materials" });
		expect((within(section).getByRole("button") as HTMLButtonElement).disabled).toBe(true);
	});
});

describe("helpers", () => {
	it("keeps evidence the Materials list can't show", () => {
		const [draft] = braMaterials();
		const notes = evidenceNotes(
			[
				{ label: "Draft", detail: null, url: null, thread: null, path: `main:${BRA_DIR}/Northwind.md` },
				{ label: "Repo", detail: null, url: null, thread: null, path: "/Users/ada/src/repo" },
				{ label: "Worker", detail: null, url: null, thread: "thr_w", path: null },
			],
			[draft!],
		);
		expect(notes.map((e) => e.label)).toEqual(["Repo", "Worker"]);
	});
	it("formats sizes", () => {
		expect([sizeText(900), sizeText(48_213), sizeText(1_204_000)]).toEqual(["900 B", "47 KB", "1.1 MB"]);
	});
	it("parses CSV with quotes and TSV", () => {
		expect(parseCsv('a,b\n"x, y","say ""hi"""\n')).toEqual([
			["a", "b"],
			["x, y", 'say "hi"'],
		]);
		expect(parseCsv("a\tb\n1\t2")).toEqual([
			["a", "b"],
			["1", "2"],
		]);
	});
	it("keeps the host id the preview reads from", () => {
		const open = braMaterials()[0]!.open;
		expect(open.is === "host" && open.machine.hostId).toBe(MAIN_HOST);
	});
});
