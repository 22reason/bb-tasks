// Fixtures typed by shared/model.ts, and RPC handlers over an in-memory board
// so the component tests exercise the same calls the server answers.
import type { PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import type { Overview, RpcContract, SetupStatus } from "../shared/contract";
import type {
	Answer,
	Ask,
	BareHold,
	BoardRow,
	Config,
	Counts,
	InboxEntry,
	Item,
	ItemKind,
	ItemStatus,
	Material,
	ProjectRef,
	SecretForm,
	SecretFormState,
	TaskDetail,
	TaskStatus,
	TaskSummary,
	TreeNode,
} from "../shared/model";
import type { QueueWait } from "../shared/queue";

export const now = Date.UTC(2026, 10, 20, 10, 0, 0);
export const mainThread = "thr_main0000001";
export const orchestrator = "thr_orchlin0001";
export const worker = "thr_worker00001";

export const lin: ProjectRef = {
	projectId: "proj_lin",
	slug: "lin",
	name: "Lingo",
	prefix: "LIN",
	color: "#3b82f6",
};
export const lum: ProjectRef = {
	projectId: "proj_lum",
	slug: "lum",
	name: "Lumen",
	prefix: "LUM",
	color: "#f59e0b",
};

export function askFixture(kind: ItemKind, overrides: Partial<Ask> = {}): Ask {
	const base: Ask = {
		kind,
		ask: `A ${kind} for you`,
		why: "The worker needs this to go on.",
		options: [],
		pick: null,
		steps: [],
		needsOutput: false,
		agentCanRun: false,
		evidence: [],
		secret: null,
		details: null,
		legacy: false,
	};
	switch (kind) {
		case "decision":
			Object.assign(base, {
				ask: "Where should receipt photos live?",
				why: "The receipt view stores photos. Pick where.",
				options: [
					{
						label: "Keep photos on the phone",
						detail: "No upload, no bucket.",
					},
					{
						label: "Upload to the new bucket",
						detail: "Shared across devices.",
					},
					{ label: "Ask later", detail: null },
				],
				pick: 0,
			});
			break;
		case "approval":
			Object.assign(base, {
				ask: "Approve the production deploy of receipts",
				steps: [
					{
						do: "Read the diff",
						where: "https://github.com/x/receipts/pull/12",
						values: [],
						command: null,
						check: "The diff only touches receipts/.",
					},
				],
			});
			break;
		case "action":
			Object.assign(base, {
				ask: "Add the DNS record for receipts",
				why: "The receipts domain needs a TXT record before the certificate can be issued.",
				steps: [
					{
						do: "Add a TXT record",
						where: "Cloudflare > example.com > DNS",
						values: [
							{ label: "Name", value: "_acme.receipts" },
							{ label: "Value", value: "token-123" },
						],
						command: null,
						check: "The record shows in the list.",
					},
					{
						do: "Check it resolved",
						where: "/Users/ada/src/receipts",
						values: [],
						command: "dig +short TXT _acme.receipts.example.com",
						check: "Paste the output here.",
					},
				],
				needsOutput: true,
			});
			break;
		case "secret":
			Object.assign(base, {
				ask: "Add the receipts API key",
				secret: {
					names: ["RECEIPTS_TOKEN"],
					writeEnv: null,
					purpose: "Read receipts",
					thread: worker,
				},
				steps: [
					{
						do: "Create a key",
						where: "https://receipts.example/keys",
						values: [{ label: "Key name", value: "RECEIPTS_TOKEN" }],
						command: null,
						check: "The key shows in bb secrets.",
					},
				],
			});
			break;
		case "question":
			Object.assign(base, { ask: "Which account should own the bucket?" });
			break;
		case "review":
			Object.assign(base, {
				ask: "Review the receipt view",
				steps: [
					{
						do: "Open the preview",
						where: "https://preview.example/receipts",
						values: [],
						command: null,
						check: "Photos load.",
					},
				],
			});
			break;
		case "blocked":
			Object.assign(base, {
				ask: "Unblock the simulator lease",
				agentCanRun: true,
			});
			break;
		case "failed":
			Object.assign(base, {
				ask: "The receipts worker failed",
				why: "The provider returned 529 three times.",
			});
			break;
	}
	return { ...base, ...overrides };
}

let nextId = 5100;
export function itemFixture(
	kind: ItemKind,
	overrides: Omit<Partial<Item>, "ask"> & { ask?: Partial<Ask> } = {},
): Item {
	const { ask, ...rest } = overrides;
	const id = rest.id ?? String(nextId++);
	return {
		id,
		number: Number(id) - 5000,
		project: lin,
		task: { id: "5001", key: "LIN-7", title: "Receipt view" },
		ask: askFixture(kind, ask),
		bb:
			kind === "failed"
				? { is: "failure", thread: worker, request: "req_1", seq: 3 }
				: null,
		secretForm: null,
		secretOverwrite: false,
		owner: { is: "orchestrator", slug: "lin" },
		source: worker,
		target: orchestrator,
		dueAt: null,
		status: { is: "waiting" },
		stopsWork: kind === "failed",
		band: kind === "failed" ? "stopped" : "goes_on",
		snooze: null,
		snoozedNow: false,
		revision: 1,
		createdAt: now - 3600_000,
		updatedAt: now - 3600_000,
		materials: [],
		...rest,
	};
}

/** bb's secret form on a secret item, in each state the Inbox shows. */
export function secretFormFixture(
	state: SecretFormState,
	overrides: Partial<SecretForm> = {},
): SecretForm {
	const base: SecretForm = {
		state,
		via: "thread",
		thread: worker,
		threadTitle: "LIN-7: Receipt view",
		request: state === "asking" ? null : "pint_k567qgk568",
		chained: state !== "asking",
		at: now - 60_000,
		expiresAt: state === "waiting" ? now + 7 * 60_000 + 20_000 : null,
		reason:
			state === "cancelled"
				? "The command that opened it stopped"
				: state === "expired"
					? "No one filled it in before it timed out"
					: state === "failed"
						? "The file changed twice while bb wrote it, so bb wrote nothing"
						: state === "unconfirmed"
							? "The thread never said whether bb wrote the file. Check the file, or fill it in again"
							: null,
		path: state === "asking" ? null : "/Users/ada/src/lumen/.env",
		machine: state === "written" ? "laptop" : null,
		names: ["RECEIPTS_TOKEN"],
	};
	return { ...base, ...overrides };
}

export const answerFixture = (overrides: Partial<Answer> = {}): Answer => ({
	action: "pick",
	option: 0,
	tookPick: true,
	text: "Keep photos on the phone",
	by: { is: "user", name: "ada" },
	at: now - 600_000,
	messageId: "6001",
	...overrides,
});

export function answeredFixture(
	status: ItemStatus,
	overrides: Partial<Item> = {},
): Item {
	return itemFixture("decision", { status, ...overrides });
}

export const STATUSES: TaskStatus[] = [
	{ is: "waiting_on_you", items: ["5100"] },
	{ is: "waiting_on_agent", items: ["5101"] },
	{ is: "waiting_on_task", tasks: ["5002"] },
	{ is: "waiting_on_dismissed", items: ["5102"] },
	{ is: "working" },
	{ is: "idle" },
	{ is: "queued" },
	{
		is: "held",
		hold: { kind: "review", reason: "Check the preview before merge" },
	},
	{ is: "done", result: "Shipped in #12" },
	{ is: "failed", reason: "Provider error" },
	{ is: "cancelled", reason: "Not needed" },
];

export function taskFixture(
	number: number,
	overrides: Partial<TaskSummary> = {},
): TaskSummary {
	const status = overrides.status ?? STATUSES[number % STATUSES.length]!;
	return {
		id: String(5000 + number),
		key: `LIN-${number}`,
		number,
		project: lin,
		title: `Task number ${number}`,
		state:
			status.is === "done"
				? "completed"
				: status.is === "failed"
					? "failed"
					: status.is === "cancelled"
						? "canceled"
						: status.is === "held"
							? "blocked"
							: status.is.startsWith("waiting")
								? "waiting"
								: "ready",
		status,
		owner: { is: "orchestrator", slug: "lin" },
		threads: [
			{
				thread: `thr_w${number}`,
				as: "worker",
				title: `LIN-${number}: worker`,
				glyph: status.is === "working" ? "working" : "idle",
			},
		],
		needs: [],
		openItems: status.is === "waiting_on_you" ? 1 : 0,
		last: {
			text: "Opened a PR",
			by: { is: "orchestrator", slug: "lin" },
			at: now - 120_000,
			outcome: "pr",
		},
		activityAt: now - 120_000 - number * 1000,
		createdAt: now - 86_400_000,
		doneAt: status.is === "done" ? now - 60_000 : null,
		...overrides,
	};
}

export function holdFixture(overrides: Partial<BareHold> = {}): BareHold {
	return {
		task: taskFixture(9, {
			status: {
				is: "held",
				hold: { kind: "review", reason: "Check the preview before merge" },
			},
		}),
		hold: { kind: "review", reason: "Check the preview before merge" },
		createdAt: now - 1800_000,
		...overrides,
	};
}

export const configFixture = (overrides: Partial<Config> = {}): Config => ({
	main: mainThread,
	mainModel: {
		providerId: "claude-code",
		model: "claude-opus-5-5",
		reasoningLevel: "high",
	},
	summaryModel: null,
	setupDone: true,
	orders: {
		text: "Ship small PRs.",
		by: { is: "user", name: "ada" },
		at: now - 86_400_000,
		messageId: "900",
	},
	...overrides,
});

export const countsFixture = (overrides: Partial<Counts> = {}): Counts => ({
	waiting: 3,
	snoozed: 0,
	open: 12,
	working: 2,
	badge: "warning",
	...overrides,
});

export function overviewFixture(overrides: Partial<Overview> = {}): Overview {
	return {
		registry: {
			config: configFixture(),
			projects: [
				{ ...lin, orchestrator, summarizer: null, registryId: "800" },
				{ ...lum, orchestrator: null, summarizer: null, registryId: "801" },
			],
		},
		counts: countsFixture(),
		projects: [
			{
				...lin,
				orchestrator,
				summarizer: null,
				registryId: "800",
				open: 10,
				waiting: 3,
			},
			{
				...lum,
				orchestrator: null,
				summarizer: null,
				registryId: "801",
				open: 2,
				waiting: 0,
			},
		],
		live: "live",
		boardUrl: "http://127.0.0.1:8787",
		...overrides,
	};
}

export function detailFixture(
	task: TaskSummary = taskFixture(7, { status: STATUSES[0] }),
	overrides: Partial<TaskDetail> = {},
): TaskDetail {
	return {
		task,
		description: "Build the receipt view.\n\nPhotos and totals.",
		prompt: { text: "Build the receipt view with photos.", thread: mainThread },
		summary: {
			text: "Waiting on the photo decision; the view is built.",
			at: now - 300_000,
		},
		timeline: [
			{
				is: "event",
				cursor: "c1",
				by: { is: "orchestrator", slug: "lin" },
				at: now - 7200_000,
				type: "task.created",
				text: "created the task",
			},
			{
				is: "reply",
				messageId: "6100",
				by: { is: "orchestrator", slug: "lin" },
				at: now - 3600_000,
				text: "Started a worker on the view.",
				labels: { outcome: "start", thread: worker, area: "ui" },
				reactions: [{ emoji: "👀", count: 1, mine: false }],
				outcome: "start",
				answer: null,
				delivery: null,
			},
		],
		outcomes: [
			{
				messageId: "6100",
				kind: "start",
				text: "Started a worker on the view.",
				thread: worker,
				by: { is: "orchestrator", slug: "lin" },
				at: now - 3600_000,
			},
		],
		items: [],
		materials: [],
		...overrides,
	};
}

// ---- BRA-2: a draft on main, as the user met it on the phone ------------------------------

export const MAIN_HOST = "host_d9h9xivabn";
export const BRA_DIR = "/Users/ada/notes/Case studies";
export const BRA_DESCRIPTION = `Draft written from section 2.3 of the Contoso offer: ${BRA_DIR}/Northwind.md, sources in "Northwind - sources.md". Waiting on Ada's decisions.`;

/** What the server derives for BRA-2: both files on main, and a chart attached on OB. */
export function braMaterials(): Material[] {
	const file = (name: string): Material => ({
		key: `host:${MAIN_HOST}:${BRA_DIR}/${name}`,
		name,
		label: null,
		from: "Description",
		open: {
			is: "host",
			path: `${BRA_DIR}/${name}`,
			machine: { hostId: MAIN_HOST, name: "main", via: "thread" },
		},
		view: "markdown",
	});
	return [
		file("Northwind.md"),
		file("Northwind - sources.md"),
		{
			key: "attachment:att_chart",
			name: "savings-chart.png",
			label: null,
			from: "Outcome: build",
			open: {
				is: "attachment",
				attachmentId: "att_chart",
				on: "5202",
				type: "image/png",
				size: 48_213,
			},
			view: "image",
		},
		{
			key: "attachment:att_offer",
			name: "Contoso offer.pdf",
			label: null,
			from: "Reply by the bra orchestrator",
			open: {
				is: "attachment",
				attachmentId: "att_offer",
				on: "5202",
				type: "application/pdf",
				size: 1_204_000,
			},
			view: "pdf",
		},
	];
}

export function boardRow(
	id: string,
	overrides: Partial<BoardRow> = {},
): BoardRow {
	return {
		id,
		channel: "tasks/lin",
		by: { is: "orchestrator", slug: "lin" },
		text: `Message ${id}`,
		labels: {},
		reactions: [],
		replies: 0,
		at: now - 60_000,
		editedAt: null,
		task: null,
		opens: null,
		...overrides,
	};
}

export const setupFixture = (
	overrides: Partial<SetupStatus> = {},
): SetupStatus => ({
	settings: {
		url: "set",
		userToken: "set",
		botToken: "set",
		mainToken: "missing",
		orchToken: "set",
	},
	board: "ready",
	schemas: { "bb.ask@1": "registered", "bb.answer@1": "registered" },
	rules: "off",
	watchers: "on",
	notifier: "on",
	agents: "off",
	summaries: "off",
	live: "live",
	mcpCommand:
		'claude mcp add --scope user --transport http board "${BOARD_MCP_URL}"',
	import: { lastRun: null, ok: null, report: null },
	...overrides,
});

export const treeFixture: TreeNode[] = [
	{
		thread: mainThread,
		parent: null,
		role: "main",
		title: "Main",
		glyph: "idle",
		task: null,
	},
	{
		thread: orchestrator,
		parent: mainThread,
		role: "orchestrator",
		title: "LIN orchestrator",
		glyph: "working",
		task: null,
	},
	{
		thread: worker,
		parent: orchestrator,
		role: "worker",
		title: "LIN-7: Receipt view",
		glyph: "working",
		task: "LIN-7",
	},
];

/** A small in-memory board behind the RPC handlers. Tests read `calls` and change `state`. */
export function makeBoard(
	initial: {
		entries?: InboxEntry[];
		answered?: InboxEntry[];
		tasks?: TaskSummary[];
	} = {},
) {
	const state = {
		entries: initial.entries ?? [],
		answered: initial.answered ?? [],
		tasks: initial.tasks ?? [
			taskFixture(7, { status: STATUSES[0] }),
			taskFixture(8, { status: { is: "working" } }),
		],
		overview: overviewFixture(),
		detail: null as TaskDetail | null,
		threads: {
			"bb/orders": [
				boardRow("900", {
					channel: "bb/orders",
					by: { is: "user", name: "ada" },
					text: "Ship small PRs.",
				}),
			],
			"tasks/lin": [
				boardRow("5007", {
					text: "Receipt view\n\nBuild it.",
					labels: { "board.number": "7", "thread.thr_worker00001": "worker" },
					replies: 1,
					task: { state: "ready", hold: null },
					opens: { task: "5007" },
				}),
			],
		} as Record<string, BoardRow[]>,
		replies: {
			"5007": [
				boardRow("6100", {
					text: "Started a worker.",
					labels: { outcome: "start" },
				}),
			],
		} as Record<string, BoardRow[]>,
		failAnswer: null as string | null,
		/** materials.list answers, by item or task id. */
		materials: {} as Record<string, Material[]>,
		/** bb's queued messages, as queue.list returns them. */
		queue: [] as QueueWait[],
		/**
		 * The secret input's server: "inbox" opens it; "thread" falls back to bb's form; a string
		 * refuses the open with those words. `saveError` refuses Save.
		 */
		secretInput: "inbox" as "inbox" | "thread" | { refuse: string },
		saveError: null as string | null,
		/** Names the env file sets already, for an item whose secret.overwrite label is yes. */
		secretPresent: [] as string[],
		/** Inputs opened, by nonce: "open", "saved" or "cancelled". */
		secretSessions: {} as Record<string, "open" | "saved" | "cancelled">,
	};
	const setSecretForm = (id: string, form: SecretForm | null) => {
		state.entries = state.entries.map((entry) =>
			entry.is === "item" && entry.item.id === id
				? { is: "item", item: { ...entry.item, secretForm: form } }
				: entry,
		);
	};
	const secretItem = (id: string): Item => {
		const entry = state.entries.find((e) => e.is === "item" && e.item.id === id);
		if (!entry || entry.is !== "item") throw new Error(`No waiting item ${id}`);
		return entry.item;
	};
	const SECRET_PATH = "/Users/ada/src/lumen/.env";
	const findRow = (id: string): BoardRow | null => {
		for (const rows of [
			...Object.values(state.threads),
			...Object.values(state.replies),
		]) {
			const row = rows.find((candidate) => candidate.id === id);
			if (row) return row;
		}
		return null;
	};
	const counts = (): Counts => countsFixture({ waiting: state.entries.length });
	const answerEntry = (id: string, answer: Answer): InboxEntry => {
		const entry = state.entries.find(
			(candidate) =>
				(candidate.is === "item"
					? candidate.item.id
					: candidate.hold.task.id) === id,
		);
		if (!entry) throw new Error(`No waiting item ${id}`);
		state.entries = state.entries.filter((candidate) => candidate !== entry);
		const answered: InboxEntry =
			entry.is === "item"
				? {
						is: "item",
						item: {
							...entry.item,
							status: {
								is: "with_agent",
								answer,
								delivery: {
									status: "sending",
									thread: orchestrator,
									at: now,
									error: null,
								},
								claimedUntil: null,
							},
						},
					}
				: entry;
		state.answered = [answered, ...state.answered];
		return answered;
	};
	const handlers: PluginRpcTestHandlers<RpcContract> = {
		overview: () => ({ ...state.overview, counts: counts() }),
		"inbox.list": ({ view }) => ({
			entries: view === "waiting" ? state.entries : state.answered,
			counts: counts(),
		}),
		"inbox.answer": (input) => {
			if (state.failAnswer) throw new Error(state.failAnswer);
			return {
				entry: answerEntry(
					input.id,
					answerFixture({
						action: input.action,
						option: input.option ?? null,
						text: input.text ?? "",
						messageId: `r-${input.clientId}`,
					}),
				),
			};
		},
		"inbox.answerMany": ({ answers }) => ({
			entries: [],
			failed: answers.map((answer) => ({ id: answer.id, error: "not used" })),
		}),
		"inbox.dismiss": (input) => ({
			entry: answerEntry(
				input.id,
				answerFixture({ action: "dismiss", text: input.reason ?? "" }),
			),
		}),
		"inbox.snooze": ({ id, until }) => {
			const entry = state.entries.find(
				(candidate) => candidate.is === "item" && candidate.item.id === id,
			);
			if (!entry || entry.is !== "item") throw new Error("missing");
			const item: Item = {
				...entry.item,
				snooze: { until, atRevision: entry.item.revision },
				snoozedNow: true,
			};
			state.entries = state.entries.map((candidate) =>
				candidate === entry ? { is: "item", item } : candidate,
			);
			return { entry: { is: "item", item } };
		},
		"inbox.unsnooze": ({ id }) => {
			const entry = state.entries.find(
				(candidate) => candidate.is === "item" && candidate.item.id === id,
			);
			if (!entry || entry.is !== "item") throw new Error("missing");
			const item: Item = { ...entry.item, snooze: null, snoozedNow: false };
			state.entries = state.entries.map((candidate) =>
				candidate === entry ? { is: "item", item } : candidate,
			);
			return { entry: { is: "item", item } };
		},
		"inbox.requestSecret": ({ id }) => {
			const form = secretFormFixture("asking", { at: now });
			state.entries = state.entries.map((entry) =>
				entry.is === "item" && entry.item.id === id
					? { is: "item", item: { ...entry.item, secretForm: form } }
					: entry,
			);
			const { threadTitle: _, ...stored } = form;
			return { opened: worker, form: stored };
		},
		"inbox.openSecretInput": ({ id }) => {
			const item = secretItem(id);
			const names = item.ask.secret?.names ?? [];
			if (typeof state.secretInput === "object") throw new Error(state.secretInput.refuse);
			if (state.secretInput === "thread") {
				const form = secretFormFixture("asking", { at: now, names });
				setSecretForm(id, form);
				const { threadTitle: _, ...stored } = form;
				return { via: "thread" as const, opened: worker, form: stored };
			}
			for (const [nonce, s] of Object.entries(state.secretSessions))
				if (s === "open") state.secretSessions[nonce] = "cancelled";
			const nonce = `nonce${String(Object.keys(state.secretSessions).length + 1).padStart(38, "0")}`;
			state.secretSessions[nonce] = "open";
			const form = secretFormFixture("waiting", {
				via: "inbox",
				request: "in_0123456789abcdef",
				chained: false,
				at: now,
				expiresAt: now + 10 * 60_000,
				path: SECRET_PATH,
				machine: "laptop",
				names,
			});
			setSecretForm(id, form);
			const { threadTitle: _, ...stored } = form;
			return {
				via: "inbox" as const,
				form: stored,
				session: {
					nonce,
					expiresAt: now + 10 * 60_000,
					expiresInMs: 10 * 60_000,
					names,
					path: SECRET_PATH,
					machine: "laptop",
					overwrite: item.secretOverwrite,
					replaces: item.secretOverwrite ? state.secretPresent : [],
				},
			};
		},
		"inbox.saveSecretInput": ({ id, nonce }) => {
			if (state.secretSessions[nonce] !== "open")
				throw new Error("This input has closed. Fill in secrets opens a new one.");
			state.secretSessions[nonce] = "saved";
			const item = secretItem(id);
			if (state.saveError) {
				const form = secretFormFixture("failed", { via: "inbox", reason: state.saveError, path: SECRET_PATH });
				setSecretForm(id, form);
				throw new Error(state.saveError);
			}
			const form = secretFormFixture("written", {
				via: "inbox",
				at: now,
				path: SECRET_PATH,
				machine: "laptop",
				names: item.ask.secret?.names ?? [],
			});
			setSecretForm(id, form);
			answerEntry(id, answerFixture({ action: "secret_added", text: `written to ${SECRET_PATH} on laptop.` }));
			const { threadTitle: _, ...stored } = form;
			return { form: stored };
		},
		"inbox.cancelSecretInput": ({ id, nonce }) => {
			if (state.secretSessions[nonce] === "open") {
				state.secretSessions[nonce] = "cancelled";
				setSecretForm(
					id,
					secretFormFixture("cancelled", { via: "inbox", reason: "You closed the input", at: now }),
				);
			}
			const entry = state.entries.find((e) => e.is === "item" && e.item.id === id);
			const form = entry?.is === "item" ? entry.item.secretForm : null;
			if (!form) return { form: null };
			const { threadTitle: _, ...stored } = form;
			return { form: stored };
		},
		"inbox.redeliver": () => ({
			delivery: {
				status: "started",
				thread: orchestrator,
				at: now,
				error: null,
			},
		}),
		"tasks.list": ({ filter }) => {
			const tasks = state.tasks.filter((task) =>
				filter === "done"
					? ["done", "failed", "cancelled"].includes(task.status.is)
					: filter === "waiting"
						? task.status.is === "waiting_on_you"
						: filter === "open"
							? !["done", "failed", "cancelled"].includes(task.status.is)
							: true,
			);
			return { tasks, total: tasks.length };
		},
		"tasks.get": (input) => {
			const task = state.tasks.find((candidate) =>
				"key" in input
					? candidate.key === input.key
					: candidate.id === input.id,
			);
			if (!task) throw new Error("No such task");
			return state.detail ?? detailFixture(task);
		},
		"materials.list": ({ id }) => ({ materials: state.materials[id] ?? [] }),
		"tasks.forThread": () => ({
			role: "worker",
			tasks: state.tasks.slice(0, 1),
			items: state.entries.flatMap((entry) =>
				entry.is === "item" ? [entry.item] : [],
			),
		}),
		"tasks.message": ({ id }) => ({
			task: state.tasks.find((task) => task.id === id)!,
		}),
		"tasks.cancel": ({ id }) => ({
			task: state.tasks.find((task) => task.id === id)!,
		}),
		"tasks.refreshSummary": () => ({ queued: true }),
		"tasks.rowBadges": ({ threadIds }) =>
			Object.fromEntries(
				threadIds.map((id) => [
					id,
					id === worker
						? {
								key: "LIN-7",
								color: lin.color,
								waiting: 1,
								glyph: "working" as const,
							}
						: null,
				]),
			),
		"queue.list": () => ({ waits: state.queue, at: now }),
		"tree.get": () => ({ nodes: treeFixture }),
		"board.channels": () => ({
			channels: Object.entries(state.threads).map(([name, rows]) => ({
				name,
				threads: rows.length,
				lastAt: now,
			})),
		}),
		"board.threads": ({ channel }) => ({
			rows: state.threads[channel] ?? [],
			more: null,
		}),
		"board.thread": ({ id }) => {
			const root =
				findRow(id) ??
				boardRow(id, {
					text: `Task ${id}`,
					labels: { "board.number": "7", area: "ui" },
				});
			return { root, replies: state.replies[id] ?? [] };
		},
		"board.reply": ({ re, text, clientId }) => {
			const row = boardRow(`r-${clientId}`, {
				text,
				by: { is: "user", name: "ada" },
			});
			state.replies[re] = [...(state.replies[re] ?? []), row];
			const root = findRow(re);
			if (root) root.replies += 1;
			return { row };
		},
		"board.react": ({ id, emoji, on }) => {
			const row = findRow(id) ?? boardRow(id);
			const existing = row.reactions.find(
				(reaction) => reaction.emoji === emoji,
			);
			if (on && !existing)
				row.reactions = [...row.reactions, { emoji, count: 1, mine: true }];
			if (!on && existing)
				row.reactions = row.reactions.filter(
					(reaction) => reaction !== existing,
				);
			return { row };
		},
		"board.label": ({ id, set, unset }) => {
			const row = findRow(id) ?? boardRow(id);
			row.labels = { ...row.labels, ...(set ?? {}) };
			for (const key of unset ?? []) delete row.labels[key];
			return { row };
		},
		"config.update": () => configFixture(),
		"main.assign": () => configFixture(),
		"main.create": () => configFixture(),
		"main.setModel": () => configFixture(),
		"orders.post": () => configFixture(),
		"projects.update": ({ projectId }) => ({
			...(projectId === lum.projectId ? lum : lin),
			orchestrator: null,
			summarizer: null,
			registryId: "800",
		}),
		"threads.candidates": () => ({
			threads: [
				{ id: orchestrator, title: "LIN orchestrator", project: "Lingo" },
			],
		}),
		"providers.catalog": () => ({
			providers: [
				{
					id: "claude-code",
					name: "Claude Code",
					models: [{ id: "claude-opus-5-5", reasoning: ["high", "max"] }],
				},
			],
		}),
		"setup.status": () => setupFixture(),
		"setup.provision": () => setupFixture(),
		"setup.import": ({ dryRun, board }) => ({
			dryRun,
			board: board ?? "bb",
			written: 120,
			skipped: 2,
			failed: [],
			differences: [],
			reportPath: "/tmp/report.md",
		}),
		"setup.reconcile": ({ board }) => ({
			dryRun: true,
			board: board ?? "bb",
			written: 0,
			skipped: 0,
			failed: [],
			differences: [],
			reportPath: "/tmp/reconcile.md",
		}),
		"setup.switch": (input) =>
			setupFixture(
				Object.fromEntries(
					Object.entries(input).map(([key, on]) => [key, on ? "on" : "off"]),
				),
			),
	};
	return { state, handlers };
}

export const asEntry = (item: Item): InboxEntry => ({ is: "item", item });

export const bra: ProjectRef = {
	projectId: "proj_bra",
	slug: "bra",
	name: "Branding",
	prefix: "BRA",
	color: "#8b5cf6",
};
const braOrchestrator = "thr_orchbra001";
const braPath = "/Users/ada/notes/Case studies/Northwind.md";
/** About 90 characters with no break opportunity: what overflowed the card on a phone. */
export const braToken =
	"northwind_case_study_draft_2026_11_18_numbers_reconciled_by_the_orchestrator_final_v3";

/** BRA-2 as it showed on a phone: OB plumbing labels on the root, a long path, a three-way decision. */
export function bra2Fixture() {
	const decision = itemFixture("decision", {
		id: "5140",
		project: bra,
		task: { id: "5202", key: "BRA-2", title: "Northwind case study" },
		owner: { is: "orchestrator", slug: "bra" },
		target: braOrchestrator,
		ask: {
			ask: `Which version of the Northwind case study should become the canonical note, ${braToken}?`,
			why: `Two drafts disagree on the numbers. The newer one lives at ${braPath} and cites https://example.com/investors/2025-annual-report.pdf`,
			options: [
				{
					label: `Keep the newer draft ${braToken}`,
					detail: `Overwrites ${braPath} and archives the old one.`,
				},
				{
					label: "Merge both drafts into one note",
					detail: `The orchestrator reconciles the numbers into ${braToken} and lists what changed.`,
				},
				{ label: "Leave both as they are", detail: null },
			],
			pick: 1,
		},
	});
	const task = taskFixture(2, {
		id: "5202",
		key: "BRA-2",
		project: bra,
		title: "Northwind case study",
		status: { is: "waiting_on_you", items: ["5140"] },
		owner: { is: "orchestrator", slug: "bra" },
		threads: [
			{
				thread: braOrchestrator,
				as: "owner",
				title: "BRA orchestrator",
				glyph: "idle",
			},
		],
		needs: [
			{ is: "item", id: "5140", ask: decision.ask.ask, status: "waiting" },
		],
		openItems: 1,
	});
	const detail = detailFixture(task, {
		description: `Turn the [call notes](/Users/ada/notes/Meetings/northwind.md) into a case study. Start from **/Users/ada/notes/Drafts/northwind-v2.md**.\n\nSource: ${braPath}\n\nCommand the worker used: \`rg --files-with-matches "Northwind" /Users/ada/notes/Meetings/2026/Q3/Customer-calls\``,
		items: [decision],
		timeline: [
			{
				is: "reply",
				messageId: "6200",
				by: { is: "orchestrator", slug: "bra" },
				at: now - 3600_000,
				text: `Read ${braPath} and the newer draft.`,
				labels: {
					outcome: "research",
					thread: braOrchestrator,
					"delivery.thread": braOrchestrator,
					area: "writing",
				},
				reactions: [],
				outcome: "research",
				answer: null,
				delivery: null,
			},
		],
	});
	const root = boardRow("5202", {
		channel: "tasks/bra",
		text: "Northwind case study\n\nTurn the call notes into a case study.",
		labels: {
			"board.number": "2",
			"board.task": "waiting",
			[`thread.${braOrchestrator}`]: "owner",
			"mig.id": "bra-2",
			"bb.origin": "import",
			area: "writing",
			draft: braToken,
		},
		task: { state: "waiting", hold: null },
		opens: { task: "5202" },
	});
	return { task, detail, decision, root };
}
