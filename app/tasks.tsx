import { useMemo, useRef, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import type { VirtuosoHandle } from "react-virtuoso";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { TaskSummary } from "../shared/model";
import { BOARD_COLUMNS, age, statusLabel } from "../lib/format";
import { paths } from "../lib/route";
import { useOverview, useRead } from "../hooks/data";
import { useKeys } from "../hooks/keys";
import { useNow } from "../hooks/use-now";
import {
	ActorName,
	Empty,
	ErrorNotice,
	Glyph,
	I,
	Kbd,
	Loading,
	ProjectChip,
	StatusChip,
} from "../components/tasks/parts";

export const ROW_HEIGHT = 44;
/** Board columns show this many cards; the list shows all of them. */
const COLUMN_LIMIT = 100;

type Filter = "all" | "open" | "waiting" | "done";
const FILTERS: { id: Filter; label: string }[] = [
	{ id: "open", label: "Open" },
	{ id: "waiting", label: "Waiting on you" },
	{ id: "done", label: "Done" },
	{ id: "all", label: "All" },
];

/** The bb thread `o` opens: a working worker first, then any worker, then the owner. */
export function threadToOpen(
	task: Pick<TaskSummary, "threads">,
): string | null {
	const workers = task.threads.filter((thread) => thread.as === "worker");
	return (
		workers.find((thread) => thread.glyph === "working")?.thread ??
		workers[0]?.thread ??
		task.threads[0]?.thread ??
		null
	);
}

export function matches(task: TaskSummary, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return `${task.key} ${task.title} ${statusLabel(task.status)} ${task.last?.text ?? ""}`
		.toLowerCase()
		.includes(needle);
}

function TaskRow({
	task,
	selected,
	showProject,
	now,
	onOpen,
}: {
	task: TaskSummary;
	selected: boolean;
	showProject: boolean;
	now: number;
	onOpen: () => void;
}) {
	return (
		<button
			type="button"
			className="obt-task-row"
			aria-current={selected || undefined}
			data-task={task.key}
			style={{ height: ROW_HEIGHT }}
			onClick={onOpen}
		>
			<span className="obt-task-status">
				<StatusChip status={task.status} />
			</span>
			{showProject ? (
				<ProjectChip project={task.project} label={task.key} />
			) : (
				<span className="obt-mono obt-task-key">{task.key}</span>
			)}
			<span className="obt-task-title obt-truncate">{task.title}</span>
			<span className="obt-task-last obt-truncate obt-muted">
				{task.last ? (
					<>
						{task.last.outcome && (
							<span className="obt-outcome-tag">{task.last.outcome}</span>
						)}{" "}
						{task.last.text}
					</>
				) : null}
			</span>
			<span className="obt-task-waits">
				{task.openItems > 0 && (
					<span
						className="obt-count-waits"
						title={`${task.openItems} open inbox items`}
					>
						{task.openItems}
					</span>
				)}
			</span>
			<span className="obt-task-threads" aria-hidden>
				{task.threads.slice(0, 3).map((thread) => (
					<Glyph key={thread.thread} kind={thread.glyph} size={12} />
				))}
			</span>
			<span className="obt-mono obt-muted obt-task-age">
				{age(task.activityAt, now)}
			</span>
		</button>
	);
}

function BoardCard({
	task,
	selected,
	onOpen,
}: {
	task: TaskSummary;
	selected: boolean;
	onOpen: () => void;
}) {
	return (
		<button
			type="button"
			className="obt-board-card"
			aria-current={selected || undefined}
			data-task={task.key}
			onClick={onOpen}
		>
			<span className="obt-row">
				<ProjectChip project={task.project} label={task.key} />
				<span className="obt-grow" />
				{task.openItems > 0 && (
					<span className="obt-count-waits">{task.openItems}</span>
				)}
			</span>
			<span className="obt-board-card-title">{task.title}</span>
			<span className="obt-row obt-small obt-muted">
				<StatusChip status={task.status} />
				<span className="obt-grow" />
				<ActorName actor={task.owner} />
			</span>
		</button>
	);
}

export function TasksPage({
	projectId,
	view,
}: {
	projectId: string | null;
	view: "list" | "board";
}) {
	const navigate = useBbNavigate();
	const overview = useOverview();
	const now = useNow();
	const [filter, setFilter] = useState<Filter>("open");
	const [query, setQuery] = useState("");
	const [cursor, setCursor] = useState(0);
	const filterRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<VirtuosoHandle>(null);
	const read = useRead(
		`tasks:${projectId ?? ""}:${filter}`,
		(rpc) =>
			rpc.call("tasks.list", { ...(projectId ? { projectId } : {}), filter }),
		["tasks"],
	);
	const tasks = useMemo(
		() => (read.data?.tasks ?? []).filter((task) => matches(task, query)),
		[read.data, query],
	);
	const columns = useMemo(
		() =>
			BOARD_COLUMNS.map((column) => ({
				...column,
				tasks: tasks.filter((task) => column.statuses.includes(task.status.is)),
			})).filter(
				(column) =>
					column.tasks.length > 0 ||
					column.id === "you" ||
					column.id === "working",
			),
		[tasks],
	);
	// The board walks column by column, so j/k follow what the eye reads.
	const order = useMemo(
		() =>
			view === "board"
				? columns.flatMap((column) => column.tasks.slice(0, COLUMN_LIMIT))
				: tasks,
		[columns, tasks, view],
	);
	const index = order.length ? Math.min(cursor, order.length - 1) : -1;
	const current = index >= 0 ? order[index]! : null;
	const open = (task: TaskSummary) =>
		navigate.toPluginPanel("tasks", { subPath: paths.task(task.key) });
	const move = (by: number) => {
		if (!order.length) return;
		const next = Math.min(Math.max(index + by, 0), order.length - 1);
		setCursor(next);
		if (view === "list")
			listRef.current?.scrollIntoView({ index: next, behavior: "auto" });
		else
			(
				document.querySelector(
					`[data-task="${order[next]?.key}"]`,
				) as HTMLElement | null
			)?.scrollIntoView?.({
				block: "nearest",
			});
	};
	useKeys({
		j: () => move(1),
		k: () => move(-1),
		arrowdown: () => move(1),
		arrowup: () => move(-1),
		"/": () => filterRef.current?.focus(),
		enter: () => (current ? open(current) : false),
		o: () => {
			const thread = current ? threadToOpen(current) : null;
			if (!thread) return false;
			navigate.toThread(thread);
		},
		v: () =>
			navigate.toPluginPanel("tasks", {
				subPath: paths.tasks(projectId, view === "list" ? "board" : "list"),
				replace: true,
			}),
	});

	const project =
		overview.data?.projects.find((p) => p.projectId === projectId) ?? null;
	const head = (
		<div className="obt-page-head">
			<h1 className="obt-h1">
				{project ? (
					<ProjectChip project={project} label={project.name} />
				) : (
					"All tasks"
				)}
				{read.data && (
					<span className="obt-muted obt-mono obt-small">
						{read.data.total}
					</span>
				)}
			</h1>
			<div className="obt-segment" role="group" aria-label="Show">
				{FILTERS.map((option) => (
					<button
						key={option.id}
						type="button"
						aria-pressed={filter === option.id}
						onClick={() => setFilter(option.id)}
					>
						{option.label}
					</button>
				))}
			</div>
			<label className="obt-filter">
				<I name="Search" size={12} />
				<input
					ref={filterRef}
					value={query}
					placeholder="Filter by key, title, status"
					aria-label="Filter tasks"
					onChange={(event) => {
						setQuery(event.target.value);
						setCursor(0);
					}}
					onKeyDown={(event) => {
						if (event.key === "Escape" || event.key === "Enter") {
							event.preventDefault();
							(
								event.currentTarget.closest(
									"[data-keyroot]",
								) as HTMLElement | null
							)?.focus();
						}
					}}
				/>
				<Kbd k="/" />
			</label>
			<div className="obt-segment" role="group" aria-label="Layout">
				<button
					type="button"
					aria-pressed={view === "list"}
					onClick={() =>
						navigate.toPluginPanel("tasks", {
							subPath: paths.tasks(projectId, "list"),
							replace: true,
						})
					}
				>
					<I name="List" size={12} /> List
				</button>
				<button
					type="button"
					aria-pressed={view === "board"}
					onClick={() =>
						navigate.toPluginPanel("tasks", {
							subPath: paths.tasks(projectId, "board"),
							replace: true,
						})
					}
				>
					<I name="Columns3" size={12} /> Board
				</button>
				<Kbd k="v" />
			</div>
		</div>
	);
	if (read.error && !read.data)
		return (
			<div className="obt-page">
				{head}
				<ErrorNotice
					error={read.error}
					retry={() => void read.refetch()}
					title="Couldn't read tasks"
				/>
			</div>
		);
	if (!read.data)
		return (
			<div className="obt-page">
				{head}
				<Loading text="Reading tasks…" />
			</div>
		);
	return (
		<div className="obt-page obt-tasks-page">
			{head}
			{!tasks.length ? (
				<Empty title={query ? "No task matches" : "No tasks here"}>
					{query
						? "Clear the filter with esc, or try another word."
						: "Orchestrators file tasks on the board under tasks/."}
				</Empty>
			) : view === "list" ? (
				<Virtuoso
					ref={listRef}
					className="obt-task-list"
					role="list"
					aria-label="Tasks"
					data={tasks}
					fixedItemHeight={ROW_HEIGHT}
					computeItemKey={(_, task) => task.id}
					increaseViewportBy={ROW_HEIGHT * 6}
					itemContent={(at, task) => (
						<TaskRow
							task={task}
							selected={at === index}
							showProject={!projectId}
							now={now}
							onOpen={() => open(task)}
						/>
					)}
				/>
			) : (
				<div className="obt-board-columns" aria-label="Tasks by status">
					{columns.map((column) => (
						<section
							key={column.id}
							className="obt-board-column"
							aria-label={column.title}
						>
							<h3 className="obt-band-title">
								<span>{column.title}</span>
								<span className="obt-muted obt-mono">
									{column.tasks.length}
								</span>
							</h3>
							{column.tasks.slice(0, COLUMN_LIMIT).map((task) => (
								<BoardCard
									key={task.id}
									task={task}
									selected={current?.id === task.id}
									onOpen={() => open(task)}
								/>
							))}
							{column.tasks.length > COLUMN_LIMIT && (
								<p className="obt-small obt-muted">
									{column.tasks.length - COLUMN_LIMIT} more in the list view
								</p>
							)}
						</section>
					))}
				</div>
			)}
			<footer className="obt-key-footer">
				<span>
					<Kbd k="j" />
					<Kbd k="k" /> Move
				</span>
				<span>
					<Kbd k="enter" /> Open
				</span>
				<span>
					<Kbd k="o" /> Open bb thread
				</span>
				<span>
					<Kbd k="v" /> {view === "list" ? "Board" : "List"}
				</span>
				<span>
					<Kbd k="/" /> Filter
				</span>
			</footer>
		</div>
	);
}
