import { useState } from "react";
import { useBbContext, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type {
	ExperimentalBadge,
	ExperimentalPageTitle,
	ExperimentalThreadRowMetadataProps,
	PluginNavPanelProps,
	PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import type { RowBadge } from "../shared/model";
import { GLYPH_LABELS } from "../lib/format";
import { pageTitle, paths, routeFrom } from "../lib/route";
import { useLive, useOverview, useRead } from "../hooks/data";
import { KeyRoot } from "../hooks/keys";
import type { KeyMap } from "../hooks/keys";
import {
	Button,
	Empty,
	ErrorNotice,
	Glyph,
	I,
	LiveBanner,
	Loading,
	ProjectSquare,
} from "../components/tasks/parts";
import { KeysOverlay } from "../components/tasks/keys-overlay";
import { BoardPage } from "./board";
import { HomePage } from "./home";
import { InboxPage } from "./inbox";
import { OrdersPage } from "./orders";
import { SetupPage } from "./setup";
import { TaskPage } from "./task-page";
import { TasksPage as TaskListPage } from "./tasks";
import { TreePage } from "./tree";

/** `g x` and `?`: the same in every page of the panel. */
export function useGlobalKeys(
	currentProject: string | null,
	openKeys: () => void,
): KeyMap {
	const navigate = useBbNavigate();
	const context = useBbContext();
	const go = (subPath: string) => () =>
		navigate.toPluginPanel("tasks", { subPath });
	return {
		"g i": go(paths.inbox()),
		"g h": go(paths.home()),
		"g a": go(paths.answered()),
		"g t": go(paths.tasks(currentProject ?? context.projectId ?? null)),
		"g b": go(paths.board()),
		"g s": go(paths.setup()),
		"g r": go(paths.tree()),
		"g o": go(paths.orders()),
		"?": openKeys,
	};
}

export function TasksPage({ subPath }: PluginNavPanelProps) {
	const read = useOverview();
	const live = useLive();
	const route = routeFrom(subPath);
	const [keysOpen, setKeysOpen] = useState(false);
	const global = useGlobalKeys(
		route.page === "tasks" ? route.projectId : null,
		() => setKeysOpen(true),
	);
	let body;
	if (!read.data)
		body = read.error ? (
			<ErrorNotice
				error={read.error}
				title="Couldn't read bb Tasks"
				retry={() => void read.refetch()}
			/>
		) : (
			<Loading text="Reading the board…" />
		);
	else {
		const { config } = read.data.registry;
		if ((!config.main && !config.setupDone) || route.page === "setup")
			body = <SetupPage firstRun={!config.setupDone} />;
		else
			switch (route.page) {
				case "home":
					body = <HomePage config={config} />;
					break;
				case "inbox":
					body = (
						<InboxPage
							key={route.view}
							view={route.view}
							selected={route.selected}
						/>
					);
					break;
				case "tasks":
					body = (
						<TaskListPage
							key={route.projectId ?? "all"}
							projectId={route.projectId}
							view={route.view}
						/>
					);
					break;
				case "task":
					body = <TaskPage key={route.ref} taskRef={route.ref} />;
					break;
				case "board":
					body = <BoardPage channel={route.channel} thread={route.thread} />;
					break;
				case "tree":
					body = <TreePage />;
					break;
				case "orders":
					body = <OrdersPage />;
					break;
				default:
					body = (
						<Empty title="Page not found">
							Choose Home, Inbox or a project in the sidebar.
						</Empty>
					);
			}
	}
	return (
		<KeyRoot className="obt-root obt-panel" label="bb Tasks" global={global}>
			<LiveBanner live={live ?? read.data?.live ?? null} />
			{body}
			<KeysOverlay open={keysOpen} onOpenChange={setKeysOpen} />
		</KeyRoot>
	);
}

export function useTasksPageTitle({
	subPath,
}: PluginNavPanelProps): ExperimentalPageTitle | null {
	const route = routeFrom(subPath);
	const { data } = useOverview();
	const project =
		route.page === "tasks"
			? data?.projects.find((p) => p.projectId === route.projectId)
			: null;
	const firstRun =
		!!data && !data.registry.config.main && !data.registry.config.setupDone;
	const shown = firstRun ? "Setup" : pageTitle(route, project?.name);
	return { breadcrumbs: [{ label: shown }], windowTitle: `${shown} · Tasks` };
}

export function TasksSidebar({ subPath }: PluginNavPanelProps) {
	const read = useOverview();
	const live = useLive() ?? read.data?.live ?? null;
	const navigate = useBbNavigate();
	const route = routeFrom(subPath);
	const data = read.data;
	const row = (
		label: string,
		to: string,
		icon: string,
		active: boolean,
		count?: number,
		tone?: "waits",
	) => (
		<button
			type="button"
			className="obt-nav-row"
			aria-current={active ? "page" : undefined}
			onClick={() => navigate.toPluginPanel("tasks", { subPath: to })}
		>
			<I name={icon} size={16} />
			<span>{label}</span>
			<span className="obt-grow" />
			{count !== undefined && (
				<span
					className={`obt-nav-count ${count > 0 && tone ? "obt-nav-waits" : ""}`}
				>
					{count}
				</span>
			)}
		</button>
	);
	return (
		<nav className="obt-root obt-sidebar" aria-label="Tasks navigation">
			{read.error && (
				<ErrorNotice error={read.error} retry={() => void read.refetch()} />
			)}
			{row(
				"Home",
				paths.home(),
				"House",
				route.page === "home",
				data?.counts.waiting,
				"waits",
			)}
			{row(
				"Inbox",
				paths.inbox(),
				"Inbox",
				route.page === "inbox" && route.view === "waiting",
			)}
			{row(
				"Answered",
				paths.answered(),
				"Check",
				route.page === "inbox" && route.view === "answered",
			)}
			{row(
				"All tasks",
				paths.tasks(),
				"List",
				route.page === "tasks" && !route.projectId,
				data?.counts.open,
			)}
			{row("Board", paths.board(), "Hash", route.page === "board")}
			{row("Threads", paths.tree(), "GitBranch", route.page === "tree")}
			{row(
				"Standing orders",
				paths.orders(),
				"FileText",
				route.page === "orders",
			)}
			<h2 className="obt-nav-label">Projects</h2>
			{data?.projects
				.filter(
					(project) =>
						project.orchestrator || project.open > 0 || project.waiting > 0,
				)
				.map((project) => (
					<button
						key={project.projectId}
						type="button"
						className="obt-nav-row"
						aria-current={
							route.page === "tasks" && route.projectId === project.projectId
								? "page"
								: undefined
						}
						onClick={() =>
							navigate.toPluginPanel("tasks", {
								subPath: paths.tasks(project.projectId),
							})
						}
					>
						<span className="obt-nav-square">
							<ProjectSquare color={project.color} />
						</span>
						<span className="obt-truncate">{project.name}</span>
						<span className="obt-grow" />
						{project.waiting > 0 && (
							<span className="obt-nav-count obt-nav-waits">
								{project.waiting}
							</span>
						)}
						<span className="obt-nav-count">{project.open}</span>
					</button>
				))}
			<span className="obt-grow" />
			{row("Setup", paths.setup(), "Settings2", route.page === "setup")}
			<footer className="obt-nav-footer">
				<div className="obt-row">
					<Glyph
						kind={(data?.counts.working ?? 0) > 0 ? "working" : "idle"}
						size={12}
					/>
					<span>{data?.counts.working ?? 0} threads working</span>
				</div>
				<p data-live={live ?? "unknown"}>
					{live === "live" || live === null
						? "Board live"
						: `Board ${live.replace("_", " ")}`}{" "}
					· {data?.counts.waiting ?? 0} waiting
				</p>
			</footer>
		</nav>
	);
}

export function SettingsTasks() {
	const read = useOverview();
	const navigate = useBbNavigate();
	const config = read.data?.registry.config;
	return (
		<div className="obt-root obt-settings">
			{read.error && (
				<ErrorNotice error={read.error} retry={() => void read.refetch()} />
			)}
			{read.loading ? (
				<Loading text="Reading Tasks settings…" />
			) : (
				<>
					<div className="obt-kv">
						<span>Main</span>
						<span className="obt-mono">{config?.main ?? "Not chosen"}</span>
					</div>
					<div className="obt-kv">
						<span>Main model</span>
						<span className="obt-mono">
							{config?.mainModel?.model ?? "Not chosen"}
						</span>
					</div>
					<div className="obt-kv">
						<span>Summaries</span>
						<span className="obt-mono">
							{config?.summaryModel?.model ?? "Off"}
						</span>
					</div>
					<Button
						onClick={() =>
							navigate.toPluginPanel("tasks", { subPath: paths.setup() })
						}
					>
						Open Setup <I name="ArrowRight" />
					</Button>
				</>
			)}
		</div>
	);
}

export function useWaitingBadge(): ExperimentalBadge | null {
	const { data } = useOverview();
	if (!data || data.counts.waiting <= 0) return null;
	return {
		count: data.counts.waiting,
		tone: data.counts.badge,
		label: `${data.counts.waiting} waiting on you`,
	};
}

type BadgeMap = ReadonlyMap<string, NonNullable<RowBadge>>;

export function useRowBadges({
	threads,
}: {
	threads: readonly Pick<PluginSidebarThread, "id">[];
}): BadgeMap {
	const threadIds = [...new Set(threads.map((thread) => thread.id))]
		.filter((id) => /^thr_[a-z0-9]+$/.test(id))
		.sort();
	const { data } = useRead(
		`rowBadges:${threadIds.join(",")}`,
		async (rpc) => {
			const badges: Record<string, RowBadge> = {};
			// The contract bounds a batch at 500 ids.
			for (let i = 0; i < threadIds.length; i += 500)
				Object.assign(
					badges,
					await rpc.call("tasks.rowBadges", {
						threadIds: threadIds.slice(i, i + 500),
					}),
				);
			return badges;
		},
		["inbox", "tasks", "tree", "config"],
		{ enabled: threadIds.length > 0 },
	);
	const map = new Map<string, NonNullable<RowBadge>>();
	for (const [id, badge] of Object.entries(data ?? {}))
		if (badge) map.set(id, badge);
	return map;
}

export function ThreadBadge({
	thread,
	data,
}: ExperimentalThreadRowMetadataProps<BadgeMap>) {
	const badge = data.get(thread.id);
	if (!badge) return null;
	return (
		<span
			className={`obt-root obt-chrome-badge ${badge.waiting > 0 ? "obt-chrome-waits" : ""} ${badge.glyph === "failed" || badge.glyph === "stuck" ? "obt-chrome-bad" : ""}`}
			title={`${badge.key} · ${GLYPH_LABELS[badge.glyph]}${badge.waiting ? ` · ${badge.waiting} waiting on you` : ""}`}
		>
			<span
				className="obt-project-square"
				style={{ backgroundColor: badge.color }}
				aria-hidden
			/>
			{badge.key}
			{badge.waiting > 0 && (
				<span className="obt-chrome-count">{badge.waiting}</span>
			)}
		</span>
	);
}
