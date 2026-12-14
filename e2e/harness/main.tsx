// Renders the panel and its sidebar for ?path=<subPath>&theme=light|dark&tasks=<n>,
// over the in-memory board the component tests use. Links are recorded, not followed.
// Below 768px it renders the panel alone, full width, as bb does on a phone;
// &sidebar=1 renders the sidebar alone instead.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComponentType } from "react";
import { TasksSidebar } from "../../app/nav";
import { CHANGED_CHANNEL } from "../../shared/contract";
import {
	STATUSES,
	answerFixture,
	braMaterials,
	asEntry,
	bra,
	bra2Fixture,
	braToken,
	detailFixture,
	holdFixture,
	itemFixture,
	makeBoard,
	now,
	orchestrator,
	taskFixture,
	worker,
} from "../../app/test-fixtures";
import { renderMarkdownForReal } from "../../app/test-markdown";
import { secretFormEntries, secretInputEntry } from "./secret-fixtures";

const params = new URLSearchParams(location.search);
const subPath = params.get("path") ?? "inbox";
const dark = params.get("theme") === "dark";
const taskCount = Number(params.get("tasks") ?? 24);
const narrow = window.innerWidth < 768;
const sidebarOnly = params.get("sidebar") === "1";
document.documentElement.classList.toggle("dark", dark);
document.body.style.background = dark ? "#191917" : "#ffffff";

const app = await loadPluginApp(() => import("../../app"));
renderMarkdownForReal();
const Panel = app.navPanels[0]!.component as ComponentType<{ subPath: string }>;

const titles = [
	"Receipt view",
	"Sync contacts on launch",
	"Fix the flaky upload test",
	"Move settings to the new sheet",
	"Dark mode for the editor",
	"Retry failed webhooks",
	"Rename the billing tables",
	"Speed up the cold start",
];
const tasks = Array.from({ length: taskCount }, (_, i) =>
	taskFixture(i + 1, {
		title: titles[i % titles.length]!,
		status: STATUSES[i % STATUSES.length],
		activityAt: now - i * 7 * 60_000,
	}),
);
const bra2 = bra2Fixture();
const secrets = secretFormEntries();
const board = makeBoard({
	// Oldest activity, so it sits after the numbered tasks the perf test walks.
	tasks: [...tasks, { ...bra2.task, activityAt: now - 30 * 86_400_000 }],
	entries: [
		asEntry(bra2.decision),
		asEntry(
			itemFixture("decision", {
				id: "5130",
				band: "due",
				dueAt: now + 3 * 3600_000,
			}),
		),
		asEntry(
			itemFixture("action", { id: "5131", createdAt: now - 20 * 60_000 }),
		),
		asEntry(
			itemFixture("action", {
				id: "5136",
				project: bra,
				task: { id: "5202", key: "BRA-2", title: "Northwind case study" },
				owner: { is: "orchestrator", slug: "bra" },
				ask: {
					ask: "Export the call recording to the vault",
					why: "The case study quotes the call. Put the export at /Users/ada/notes/Attachments/2026-11-18-northwind-call-recording-export.m4a",
					steps: [
						{
							do: "Export the recording",
							where:
								"https://app.example-recorder.com/workspaces/ada/recordings/0f6c2a1e-9b7d-4c1e-8a55-2d9f0b3c7e41/export?format=m4a&quality=high",
							values: [
								{ label: "Export id", value: braToken },
								{
									label: "Destination",
									value:
										"/Users/ada/notes/Attachments/2026-11-18-northwind-call-recording-export.m4a",
								},
							],
							command:
								"ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 /Users/ada/notes/Attachments/2026-11-18-northwind-call-recording-export.m4a",
							check: "Paste the duration ffprobe prints.",
						},
					],
					needsOutput: true,
				},
			}),
		),
		asEntry(itemFixture("failed", { id: "5132" })),
		{ is: "hold", hold: holdFixture() },
		asEntry(
			itemFixture("approval", { id: "5133", createdAt: now - 90 * 60_000 }),
		),
		asEntry(
			itemFixture("secret", { id: "5134", createdAt: now - 3 * 3600_000 }),
		),
		...secrets.waiting,
		secretInputEntry(),
		asEntry(
			itemFixture("question", {
				id: "5135",
				snooze: { until: "change", atRevision: 1 },
				snoozedNow: true,
			}),
		),
	],
	answered: [
		...secrets.answered,
		asEntry(
			itemFixture("decision", {
				id: "5120",
				ask: { ask: "Which region for the bucket?" },
				status: {
					is: "with_agent",
					answer: answerFixture({ text: "eu-central-1", messageId: "7001" }),
					delivery: {
						status: "failed",
						thread: orchestrator,
						at: now,
						error: "thread is archived",
					},
					claimedUntil: null,
				},
			}),
		),
		asEntry(
			itemFixture("review", {
				id: "5121",
				status: {
					is: "resolved",
					answer: answerFixture({ action: "looks_good", text: "Looks good" }),
					result: "Merged #12",
					at: now,
				},
			}),
		),
	],
});
const seven = tasks[6]!;
board.state.detail = detailFixture(
	{
		...seven,
		key: "LIN-7",
		title: "Receipt view",
		status: STATUSES[0]!,
		needs: [
			{
				is: "item",
				id: "5130",
				ask: "Where should receipt photos live?",
				status: "waiting",
			},
		],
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
				glyph: "idle",
			},
		],
	},
	{
		items: [
			itemFixture("decision", {
				id: "5130",
				band: "due",
				dueAt: now + 3 * 3600_000,
			}),
		],
	},
);
// ---- PER-5 queue fixture (before the per-key details below read board.state.detail) ----
// ?queue=1: bb holds the orchestrator's instruction on a full host and the worker's report on
// a busy turn. window.harnessQueue.dispatch(id) plays bb dispatching one of them.
if (params.get("queue")) {
	const t = Date.now();
	board.state.queue = [
		{
			id: "qm_host",
			thread: worker,
			from: orchestrator,
			reason: { is: "host_full", running: 15, limit: 15, host: "main" },
			queuedAt: t - 334_000,
		},
		{
			id: "qm_busy",
			thread: orchestrator,
			from: worker,
			reason: { is: "busy_turn" },
			queuedAt: t - 83_000,
		},
	];
	board.state.detail = {
		...board.state.detail,
		history: {
			queue: [
				{
					thread: worker,
					from: orchestrator,
					reason: "host_full",
					text: "waited",
					queuedAt: now - 3 * 3600_000,
					acceptedAt: now - 3 * 3600_000 + 334_000,
					at: now - 3 * 3600_000 + 334_000,
				},
			],
			childStart: { at: now - 3 * 3600_000 + 340_000, thread: worker, text: "Started a worker on the view" },
			pr: {
				at: now - 2 * 3600_000,
				text: "Opened PR #42 with the receipt view",
				url: "https://github.com/acme/app/pull/42",
			},
			merge: { at: now - 3600_000, text: "Merged PR #42 as 3f2c1ab9e0d4", sha: "3f2c1ab9e0d4" },
			deploy: { at: now - 1800_000, text: "Live on production, v1.4.2" },
			report: { at: now - 600_000, text: "Receipt view shipped behind the photos flag" },
		},
	};
}
// ---- end of the PER-5 queue fixture ----
board.state.threads["tasks/bra"] = [bra2.root];
board.state.overview = {
	...board.state.overview,
	projects: [
		...board.state.overview.projects,
		{
			...bra,
			orchestrator: "thr_orchbra001",
			summarizer: null,
			registryId: "802",
			open: 1,
			waiting: 1,
		},
	],
};
// ?fixture=bra2: BRA-2's files, the draft on main and two attachments, and a review item on them.
if (params.get("fixture") === "bra2") {
	bra2.detail.materials = braMaterials();
	const review = itemFixture("review", {
		id: "5301",
		project: bra,
		task: { id: bra2.task.id, key: "BRA-2", title: bra2.task.title },
		ask: {
			ask: "Review the Northwind case study draft",
			why: "The draft follows section 2.3 of the Contoso offer. Check the savings figures against the sources.",
		},
		materials: braMaterials(),
	});
	board.state.entries = [asEntry(review), ...board.state.entries];
	board.state.materials[holdFixture().task.id] = braMaterials().slice(0, 2);
}
const DRAFT = `# Northwind\n\nNorthwind cut compressor downtime by 31% after moving maintenance planning to Contoso's scheduling model.\n\n## Savings\n\n| Year | Saved |\n| --- | --- |\n| 2024 | 1.2 M PLN |\n| 2025 | 1.9 M PLN |\n\nSources are listed in *Northwind - sources.md*.`;
const details = { "LIN-7": board.state.detail, "BRA-2": bra2.detail };
board.state.detail = null;
const handlers: typeof board.handlers = {
	...board.handlers,
	"tasks.get": (input) =>
		("key" in input && details[input.key as keyof typeof details]) ||
		board.handlers["tasks.get"](input),
};
const live = params.get("live");
if (live)
	board.state.overview = { ...board.state.overview, live: live as never };

function Shell() {
	if (narrow)
		return (
			<div className={dark ? "dark" : ""} style={{ height: "100vh" }}>
				{sidebarOnly ? (
					<TasksSidebar subPath={subPath} />
				) : (
					<Panel subPath={subPath} />
				)}
			</div>
		);
	return (
		<div
			className={dark ? "dark" : ""}
			style={{
				display: "grid",
				gridTemplateColumns: "240px 1fr",
				height: "100vh",
			}}
		>
			<div
				style={{
					borderRight: `1px solid ${dark ? "#2b2a27" : "#e6e4dd"}`,
					overflow: "auto",
				}}
			>
				<TasksSidebar subPath={subPath} />
			</div>
			<div style={{ minWidth: 0, minHeight: 0 }}>
				<Panel subPath={subPath} />
			</div>
		</div>
	);
}

performance.mark("harness:render");
const view = renderSlot(
	{ component: Shell },
	{},
	{
		rpc: handlers,
		pluginId: "board-tasks",
		filePreview: (target) =>
			target.path.endsWith(".md") ? { content: DRAFT, url: `https://bb.local/raw${target.path}` } : null,
	},
);

(window as unknown as { harnessQueue: unknown }).harnessQueue = {
	async dispatch(id: string) {
		board.state.queue = board.state.queue.filter((wait) => wait.id !== id);
		await view.emitRealtime(CHANGED_CHANNEL, { scopes: ["queue"], ids: [], live: "live", at: Date.now() });
	},
};
