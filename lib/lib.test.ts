// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ITEM_KINDS, KEYS, UNDO_MS } from "../shared/contract";
import {
	askFixture,
	holdFixture,
	itemFixture,
	now,
	taskFixture,
	treeFixture,
} from "../app/test-fixtures";
import { sections } from "../app/inbox";
import { parseLabels } from "../app/board";
import { flattenTree } from "../app/tree";
import { matches, threadToOpen } from "../app/tasks";
import { answerWords, cardKeys, copyText, keyName } from "./card";
import { AnswerQueue } from "./pending";
import {
	answerId,
	deadline,
	deliveryText,
	pathsAsCode,
	splitLabels,
	tomorrowAtNine,
} from "./format";
import { paths, routeFrom } from "./route";

afterEach(() => {
	vi.useRealTimers();
});

const keysOf = (kind: (typeof ITEM_KINDS)[number], ask = {}) =>
	cardKeys({ is: "item", item: itemFixture(kind, { ask }) }).map(
		(key) => key.key,
	);

describe("card keys", () => {
	it("gives each kind only the keys that answer it", () => {
		expect(keysOf("decision")).toEqual([
			"p",
			"1",
			"2",
			"3",
			"r",
			"s",
			"shift+s",
			"x",
			"enter",
		]);
		expect(keysOf("approval")).toEqual([
			"a",
			"shift+a",
			"r",
			"s",
			"shift+s",
			"x",
			"enter",
		]);
		expect(keysOf("action")).toEqual([
			"d",
			"r",
			"c",
			"shift+j",
			"s",
			"shift+s",
			"x",
			"enter",
		]);
		expect(keysOf("secret")).toEqual([
			"n",
			"b",
			"d",
			"r",
			"c",
			"s",
			"shift+s",
			"x",
			"enter",
		]);
		expect(keysOf("review")).toEqual(["l", "r", "s", "shift+s", "x", "enter"]);
		expect(keysOf("blocked")).toEqual([
			"d",
			"e",
			"r",
			"s",
			"shift+s",
			"x",
			"enter",
		]);
		expect(keysOf("failed")).toEqual(["t", "r", "s", "shift+s", "x", "enter"]);
		expect(keysOf("question")).toEqual(["r", "s", "shift+s", "x", "enter"]);
	});

	it("drops p when there is no pick and Done opens a box when output is needed", () => {
		expect(keysOf("decision", { pick: null })).not.toContain("p");
		const action = cardKeys({ is: "item", item: itemFixture("action") }).find(
			(key) => key.key === "d",
		);
		expect(action?.command).toEqual({ do: "box", box: "output", then: "done" });
		const plain = cardKeys({
			is: "item",
			item: itemFixture("action", { ask: { needsOutput: false } }),
		}).find((key) => key.key === "d");
		expect(plain?.command).toEqual({ do: "answer", action: "done" });
	});

	it.each([
		["review", "l", "looks_good"],
		["approval", "a", "approve"],
	] as const)(
		"%s that needs output: %s opens the output box first",
		(kind, key, then) => {
			const needs = cardKeys({
				is: "item",
				item: itemFixture(kind, { ask: { needsOutput: true } }),
			}).find((k) => k.key === key);
			expect(needs?.command).toEqual({ do: "box", box: "output", then });
			expect(needs?.label).toMatch(/paste the output/);
			const plain = cardKeys({
				is: "item",
				item: itemFixture(kind, { ask: { needsOutput: false } }),
			}).find((k) => k.key === key);
			expect(plain?.command).toEqual({ do: "answer", action: then });
		},
	);

	it("shows Send again only for a failed delivery, and unsnooze on a snoozed card", () => {
		const answer = {
			action: "pick" as const,
			option: 0,
			tookPick: true,
			text: "x",
			by: { is: "user" as const, name: "c" },
			at: now,
			messageId: "9",
		};
		const failed = itemFixture("decision", {
			status: {
				is: "with_agent",
				answer,
				delivery: { status: "failed", thread: null, at: now, error: "x" },
				claimedUntil: null,
			},
		});
		expect(cardKeys({ is: "item", item: failed })[0]).toMatchObject({
			key: "shift+r",
			command: { do: "redeliver", replyId: "9" },
		});
		const fine = itemFixture("decision", {
			status: {
				is: "with_agent",
				answer,
				delivery: { status: "started", thread: null, at: now, error: null },
				claimedUntil: null,
			},
		});
		expect(cardKeys({ is: "item", item: fine }).map((key) => key.key)).toEqual([
			"enter",
		]);
		const snoozed = itemFixture("question", {
			snoozedNow: true,
			snooze: { until: "change", atRevision: 1 },
		});
		expect(
			cardKeys({ is: "item", item: snoozed }).find((key) => key.key === "s")
				?.label,
		).toBe("Unsnooze");
	});

	it("gives held tasks looks good or Done, reply and open", () => {
		expect(
			cardKeys({ is: "hold", hold: holdFixture() }).map((key) => key.key),
		).toEqual(["l", "r", "enter"]);
		const stuck = holdFixture({ hold: { kind: "stuck", reason: "No sim" } });
		expect(cardKeys({ is: "hold", hold: stuck }).map((key) => key.key)).toEqual(
			["d", "r", "enter"],
		);
	});

	it("every key a card can take is listed in KEYS", () => {
		const listed = KEYS.flatMap((key) => key.key.split(" / ")).join(" ");
		for (const kind of ITEM_KINDS)
			for (const key of keysOf(kind)) {
				const named = /^[1-8]$/.test(key) ? "1-8" : key;
				expect(listed).toContain(named);
			}
	});

	it("words answers in plain English", () => {
		const entry = { is: "item" as const, item: itemFixture("decision") };
		expect(
			answerWords(entry, { do: "answer", action: "pick", option: 0 }),
		).toBe("Keep photos on the phone (the filer's pick)");
		expect(
			answerWords(entry, { do: "answer", action: "pick", option: 1 }),
		).toBe("Upload to the new bucket");
		expect(answerWords(entry, { do: "answer", action: "deny" })).toBe("Denied");
	});

	it("copies a command, one value, or values one per line", () => {
		const [values, command] = askFixture("action").steps;
		expect(copyText(values!)).toBe("_acme.receipts\ntoken-123");
		expect(copyText(command!)).toBe("dig +short TXT _acme.receipts.example.com");
		expect(copyText({ ...values!, values: [] })).toBeNull();
	});

	it("names keys the way KEYS does", () => {
		const k = (key: string, extra = {}) =>
			keyName({
				key,
				shiftKey: false,
				metaKey: false,
				ctrlKey: false,
				altKey: false,
				...extra,
			});
		expect(k("a")).toBe("a");
		expect(k("A", { shiftKey: true })).toBe("shift+a");
		// Caps Lock: the letter's case doesn't decide, Shift does.
		expect(k("A")).toBe("a");
		expect(k("a", { shiftKey: true })).toBe("shift+a");
		expect(k("?", { shiftKey: true })).toBe("?");
		expect(k("Enter")).toBe("enter");
		expect(k("Enter", { metaKey: true })).toBe("mod+enter");
		expect(k("Escape")).toBe("esc");
		expect(k("ArrowDown")).toBe("arrowdown");
		expect(k("Backspace")).toBe("backspace");
	});
});

describe("answer queue", () => {
	it("holds, undoes the newest, and sends each answer once at the deadline", async () => {
		vi.useFakeTimers();
		const sent: string[] = [];
		const landed = vi.fn();
		const queue = new AnswerQueue(landed);
		queue.hold("a", "A", async () => sent.push("a"));
		queue.hold("b", "B", async () => sent.push("b"));
		expect(queue.getState().pending.map((p) => p.entryId)).toEqual(["a", "b"]);
		expect(queue.undo()).toBe("b");
		expect(queue.undo("missing")).toBeNull();
		await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
		expect(sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toEqual(["a"]);
		expect(landed).toHaveBeenCalledTimes(1);
		expect(queue.getState().sent.has("a")).toBe(true);
		await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
		expect(sent).toEqual(["a"]);
		queue.settle(new Set());
		expect(queue.getState().sent.size).toBe(0);
	});

	it("replaces a second answer to the same entry, flushes at once, and records failures", async () => {
		vi.useFakeTimers();
		const sent: string[] = [];
		const queue = new AnswerQueue();
		queue.hold("a", "first", async () => sent.push("first"));
		queue.hold("a", "second", async () => sent.push("second"));
		expect(queue.getState().pending).toHaveLength(1);
		queue.hold("b", "boom", async () => {
			throw new Error("someone changed this item");
		});
		await queue.flush();
		expect(sent).toEqual(["second"]);
		expect(queue.getState().failed).toEqual({ b: "someone changed this item" });
		expect(queue.getState().sent.has("b")).toBe(false);
		await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
		expect(sent).toEqual(["second"]);
	});
});

describe("inbox sections", () => {
	it("orders due by deadline, stopped and goes on newest first, snoozed last", () => {
		const a = itemFixture("question", {
			id: "1",
			band: "due",
			dueAt: now + 2000,
		});
		const b = itemFixture("question", {
			id: "2",
			band: "due",
			dueAt: now + 1000,
		});
		const c = itemFixture("failed", { id: "3", createdAt: now - 10 });
		const d = itemFixture("decision", { id: "4", createdAt: now - 5 });
		const e = itemFixture("decision", { id: "5", createdAt: now - 1 });
		const f = itemFixture("decision", { id: "6", snoozedNow: true });
		const out = sections(
			[a, b, c, d, e, f].map((item) => ({ is: "item" as const, item })),
			"waiting",
		);
		expect(
			out.map((section) => [
				section.id,
				section.entries.map((entry) =>
					entry.is === "item" ? entry.item.id : "",
				),
			]),
		).toEqual([
			["due", ["2", "1"]],
			["stopped", ["3"]],
			["goes_on", ["5", "4"]],
			["snoozed", ["6"]],
		]);
	});
});

describe("routes and words", () => {
	it("round-trips every page", () => {
		expect(routeFrom(paths.home())).toEqual({ page: "home" });
		expect(routeFrom(paths.inbox("5130"))).toEqual({
			page: "inbox",
			view: "waiting",
			selected: "5130",
		});
		expect(routeFrom(paths.answered())).toEqual({
			page: "inbox",
			view: "answered",
			selected: null,
		});
		expect(routeFrom(paths.tasks("proj_lin", "board"))).toEqual({
			page: "tasks",
			projectId: "proj_lin",
			view: "board",
		});
		expect(routeFrom(paths.tasks())).toEqual({
			page: "tasks",
			projectId: null,
			view: "list",
		});
		expect(routeFrom(paths.task("LIN-7"))).toEqual({
			page: "task",
			ref: "LIN-7",
		});
		expect(routeFrom(paths.board("tasks/lin"))).toEqual({
			page: "board",
			channel: "tasks/lin",
			thread: null,
		});
		expect(routeFrom(paths.boardThread("5007"))).toEqual({
			page: "board",
			channel: null,
			thread: "5007",
		});
		expect(routeFrom("nope")).toEqual({ page: "missing" });
		expect(routeFrom("%E0%A4%A")).toEqual({ page: "missing" });
	});

	it("parses labels as key=value and -key", () => {
		expect(parseLabels("area=ui -stale owner=ada")).toEqual({
			set: { area: "ui", owner: "ada" },
			unset: ["stale"],
		});
		expect(parseLabels("area")).toBeNull();
		expect(parseLabels("  ")).toBeNull();
	});

	it("builds the thread tree depth first", () => {
		expect(
			flattenTree(treeFixture).map((row) => [row.node.role, row.depth]),
		).toEqual([
			["main", 0],
			["orchestrator", 1],
			["worker", 2],
		]);
	});

	it("says deadlines, delivery and 9:00 plainly", () => {
		expect(deadline(now + 90 * 60_000, now)).toBe("in 1h 30m");
		expect(deadline(now - 2 * 86_400_000, now)).toBe("overdue 2d");
		expect(
			deliveryText({
				status: "failed",
				thread: "thr_a",
				at: now,
				error: "gone",
			}),
		).toBe("Couldn't deliver to thr_a: gone");
		expect(
			new Date(
				tomorrowAtNine(new Date(2026, 10, 20, 23, 30).getTime()),
			).toString(),
		).toContain("Nov 21 2026 09:00");
	});

	it("filters tasks and picks the thread o opens", () => {
		const task = taskFixture(7);
		expect(matches(task, "number 7")).toBe(true);
		expect(matches(task, "LIN-7")).toBe(true);
		expect(matches(task, "nothing")).toBe(false);
		expect(threadToOpen({ threads: [] })).toBeNull();
		expect(
			threadToOpen({
				threads: [
					{ thread: "thr_owner", as: "owner", title: "", glyph: "idle" },
					{ thread: "thr_idle", as: "worker", title: "", glyph: "idle" },
					{ thread: "thr_busy", as: "worker", title: "", glyph: "working" },
				],
			}),
		).toBe("thr_busy");
	});
});

describe("answer ids", () => {
	it("reuses the id for the same unsent answer, and not after it went", () => {
		const a = answerId("5801", { action: "pick", option: 1 });
		expect(answerId("5801", { action: "pick", option: 1 }).id).toBe(a.id);
		expect(answerId("5801", { action: "pick", option: 2 }).id).not.toBe(a.id);
		expect(answerId("5802", { action: "pick", option: 1 }).id).not.toBe(a.id);
		a.sent();
		expect(answerId("5801", { action: "pick", option: 1 }).id).not.toBe(a.id);
	});
});

describe("labels and paths", () => {
	it("keeps OB and plugin plumbing out of the shown labels", () => {
		const { shown, internal } = splitLabels(
			{
				"board.number": "2",
				"board.task": "waiting",
				"thread.thr_orchbra001": "owner",
				"mig.id": "bra-2",
				"bb.origin": "import",
				"delivery.thread": "thr_1",
				outcome: "pr",
				area: "writing",
				due: "2026-11-21",
			},
			["board.number"],
		);
		expect(shown.map(([key]) => key)).toEqual(["area", "due"]);
		// The registry and config roots in bb/projects and bb/config.
		const registry = splitLabels({
			project: "proj_bra",
			slug: "bra",
			prefix: "BRA",
			color: "#8b5cf6",
			orch: "thr_orchbra001",
			summarizer: "thr_sum",
			main: "thr_main",
			"main.model": "claude-opus-5-5",
		});
		expect(registry.shown).toEqual([]);
		expect(internal.map(([key]) => key)).toEqual([
			"board.task",
			"thread.thr_orchbra001",
			"mig.id",
			"bb.origin",
			"delivery.thread",
			"outcome",
		]);
	});

	it("marks bare paths as code, spaces and all, and leaves the rest", () => {
		expect(
			pathsAsCode(
				"Source: /Users/ada/notes/Case studies/Northwind.md and the notes.",
			),
		).toBe(
			"Source: `/Users/ada/notes/Case studies/Northwind.md` and the notes.",
		);
		expect(pathsAsCode("Saved to ~/notes/today.md.")).toBe(
			"Saved to `~/notes/today.md`.",
		);
		// Emphasis around a path stays emphasis, around the code span.
		expect(pathsAsCode("**/Users/k/notes.md**")).toBe(
			"**`/Users/k/notes.md`**",
		);
		expect(pathsAsCode("_~/notes/today.md_")).toBe("_`~/notes/today.md`_");
		expect(pathsAsCode("see /var/my_file.txt.")).toBe(
			"see `/var/my_file.txt`.",
		);
		const untouched = [
			"See https://example.com/a/b for more.",
			"Run `cat /etc/hosts` first.",
			"```\nls /tmp/x\n```",
			"~~~\nls /tmp/x\n~~~",
			"Text\n\n    ls /tmp/x\n",
			"[the report](/tmp/report.md)",
			"[/a/b.md](/a/b.md)",
			"[see /tmp/report.md](https://example.com/r)",
			"![shot](/tmp/shot.png)",
			"[report][1]\n\n[1]: /tmp/report.md",
			'<img src="/a/b.png">',
			"<https://example.com/a/b>",
			"and/or src/app stays prose",
		];
		for (const text of untouched) expect(pathsAsCode(text)).toBe(text);
	});
});
