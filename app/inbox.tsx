import { useEffect, useMemo, useRef, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { InboxEntry, Item } from "../shared/model";
import { cardKeys, entryId } from "../lib/card";
import { KIND_LABELS, age, deadline, time } from "../lib/format";
import { paths } from "../lib/route";
import { useOverview, useRead } from "../hooks/data";
import { useKeys } from "../hooks/keys";
import { useNow } from "../hooks/use-now";
import { useContainerWidth } from "../hooks/use-container-width";
import { SecretFormTag } from "../components/tasks/secret-form";
import {
	Button,
	Empty,
	ErrorNotice,
	Glyph,
	I,
	Kbd,
	Loading,
	ProjectSquare,
} from "../components/tasks/parts";
import {
	CardFooter,
	EntryCard,
	useCardActions,
} from "../components/tasks/card";

export type InboxView = "waiting" | "answered";

type Section = {
	id: string;
	title: string;
	hint: string;
	entries: InboxEntry[];
};

const BAND_TITLES = {
	due: { title: "Due soon", hint: "nearest deadline first" },
	stopped: { title: "Work stopped", hint: "newest first" },
	goes_on: { title: "Work goes on", hint: "newest first" },
} as const;

/** Bands as the ADR orders them, holds with stopped work, snoozed below. */
export function sections(entries: InboxEntry[], view: InboxView): Section[] {
	if (view === "answered")
		return [
			{
				id: "answered",
				title: "Answered",
				hint: "newest first",
				entries: [...entries].sort((a, b) => updatedAt(b) - updatedAt(a)),
			},
		];
	const due: Item[] = [];
	const stopped: InboxEntry[] = [];
	const goesOn: Item[] = [];
	const snoozed: Item[] = [];
	for (const entry of entries) {
		if (entry.is === "hold") {
			stopped.push(entry);
			continue;
		}
		const item = entry.item;
		if (item.snoozedNow) snoozed.push(item);
		else if (item.band === "due") due.push(item);
		else if (item.band === "stopped") stopped.push(entry);
		else goesOn.push(item);
	}
	const newest = (a: InboxEntry, b: InboxEntry) => createdAt(b) - createdAt(a);
	const asEntries = (items: Item[]) =>
		items.map((item): InboxEntry => ({ is: "item", item }));
	return [
		{
			id: "due",
			...BAND_TITLES.due,
			entries: asEntries(
				due.sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)),
			),
		},
		{ id: "stopped", ...BAND_TITLES.stopped, entries: stopped.sort(newest) },
		{
			id: "goes_on",
			...BAND_TITLES.goes_on,
			entries: asEntries(goesOn).sort(newest),
		},
		{
			id: "snoozed",
			title: "Snoozed",
			hint: "back when the time comes or it changes",
			entries: asEntries(snoozed).sort(newest),
		},
	].filter((section) => section.entries.length > 0);
}
const createdAt = (entry: InboxEntry) =>
	entry.is === "item" ? entry.item.createdAt : entry.hold.createdAt;
const updatedAt = (entry: InboxEntry) =>
	entry.is === "item" ? entry.item.updatedAt : entry.hold.createdAt;

export function useInbox(view: InboxView, projectId: string | null) {
	return useRead(
		`inbox:${view}:${projectId ?? ""}`,
		(rpc) =>
			rpc.call("inbox.list", { view, ...(projectId ? { projectId } : {}) }),
		["inbox"],
	);
}

function Row({
	entry,
	selected,
	now,
	onSelect,
}: {
	entry: InboxEntry;
	selected: boolean;
	now: number;
	onSelect: () => void;
}) {
	const ref = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
	}, [selected]);
	if (entry.is === "hold") {
		const { hold } = entry;
		return (
			<button
				ref={ref}
				type="button"
				className="obt-inbox-row"
				aria-current={selected || undefined}
				data-entry={hold.task.id}
				onClick={onSelect}
			>
				<Glyph kind="held" />
				<span className="obt-row-body">
					<span className="obt-row-title">{hold.task.title}</span>
					<span className="obt-row-meta">
						<ProjectSquare color={hold.task.project.color} />
						<span className="obt-mono">{hold.task.key}</span>
						<span>·</span>
						<span>Held: {hold.hold.kind}</span>
					</span>
				</span>
				<span className="obt-row-when obt-mono">
					{age(hold.createdAt, now)}
				</span>
			</button>
		);
	}
	const { item } = entry;
	const status = item.status;
	const answer =
		status.is === "with_agent" || status.is === "resolved"
			? status.answer
			: null;
	const delivery = status.is === "with_agent" ? status.delivery : null;
	return (
		<button
			ref={ref}
			type="button"
			className={`obt-inbox-row ${item.ask.kind === "failed" ? "obt-row-bad" : ""}`}
			aria-current={selected || undefined}
			data-entry={item.id}
			onClick={onSelect}
		>
			<Glyph
				kind={
					status.is === "waiting"
						? item.ask.kind === "failed"
							? "failed"
							: "needs"
						: delivery?.status === "failed"
							? "failed"
							: status.is === "with_agent"
								? "working"
								: status.is === "dismissed"
									? "cancelled"
									: "ok"
				}
			/>
			<span className="obt-row-body">
				<span className="obt-row-title">{item.ask.ask}</span>
				<span className="obt-row-meta">
					<ProjectSquare
						color={item.project?.color ?? null}
						name={item.project?.name}
					/>
					<span className="obt-mono">
						{item.task?.key ?? item.project?.prefix ?? "Main"}
					</span>
					<span>·</span>
					<span
						className={
							item.ask.kind === "failed" || item.ask.kind === "blocked"
								? "obt-bad"
								: ""
						}
					>
						{KIND_LABELS[item.ask.kind]}
					</span>
					<SecretFormTag item={item} />
					{answer && (
						<span className="obt-truncate obt-answer-preview">
							· You: {answer.text || answer.action}
						</span>
					)}
					{delivery?.status === "failed" && (
						<span className="obt-bad">· Not delivered</span>
					)}
				</span>
			</span>
			<span className="obt-row-when obt-mono">
				{status.is !== "waiting" && answer
					? time(answer.at)
					: item.dueAt !== null
						? deadline(item.dueAt, now)
						: age(item.createdAt, now)}
			</span>
		</button>
	);
}

/** How long a done line (a saved secret input) stays. */
const FLASH_MS = 6_000;

/** The newest answer waiting in the undo window, with its countdown; else a done line for a few seconds. */
export function UndoBar({
	actions,
}: {
	actions: ReturnType<typeof useCardActions>;
}) {
	const newest = actions.queueState.pending.at(-1);
	const flash = actions.flash;
	const [, tick] = useState(0);
	useEffect(() => {
		if (!newest && !flash) return;
		const timer = setInterval(() => tick((n) => n + 1), 250);
		return () => clearInterval(timer);
	}, [newest, flash]);
	if (!newest) {
		if (!flash || Date.now() - flash.at > FLASH_MS) return null;
		return (
			<div className="obt-undo" role="status" aria-live="polite">
				<Glyph kind="ok" size={12} />
				<span className="obt-truncate">{flash.text}</span>
			</div>
		);
	}
	const seconds = Math.max(0, Math.ceil((newest.due - Date.now()) / 1000));
	const more = actions.queueState.pending.length - 1;
	return (
		<div className="obt-undo" role="status" aria-live="polite">
			<Glyph kind="working" size={12} />
			<span className="obt-truncate">
				Sending “{newest.words}” in {seconds}s
				{more > 0 ? `, ${more} more waiting` : ""}
			</span>
			<span className="obt-grow" />
			<Button small variant="ghost" onClick={() => actions.queue.undo()}>
				Undo
				<Kbd k="u" />
			</Button>
		</div>
	);
}

export function InboxPage({
	view,
	selected: selectedFromRoute = null,
	compact = false,
	projectId: fixedProject = null,
}: {
	view: InboxView;
	selected?: string | null;
	compact?: boolean;
	projectId?: string | null;
}) {
	const navigate = useBbNavigate();
	const overview = useOverview();
	const { ref: frame, width } = useContainerWidth();
	// Narrow panes show the card under its row instead of beside the list.
	const inline = compact || (width > 0 && width < 760);
	const [projectId, setProjectId] = useState<string | null>(fixedProject);
	const [query, setQuery] = useState("");
	const filterRef = useRef<HTMLInputElement>(null);
	const read = useInbox(view, projectId);
	const now = useNow();
	const [selected, setSelected] = useState<string | null>(selectedFromRoute);
	const lastIndex = useRef(0);
	const visibleRef = useRef<InboxEntry[]>([]);
	const actions = useCardActions((answered) => {
		// The next card is already there: select the one after, else the one before.
		const list = visibleRef.current;
		const at = list.findIndex((entry) => entryId(entry) === entryId(answered));
		const next = list[at + 1] ?? list[at - 1] ?? null;
		setSelected(next ? entryId(next) : null);
	});
	const { queue, queueState } = actions;

	const entries = read.data?.entries;
	// Only the whole list can say an answer landed: a project's list lacks the
	// other projects' entries, and settling from it would unhide their sends.
	useEffect(() => {
		if (!entries || view !== "waiting" || projectId) return;
		queue.settle(new Set(entries.map(entryId)));
	}, [entries, queue, view, projectId]);

	const hidden = useMemo(
		() =>
			new Set([
				...queueState.pending.map((pending) => pending.entryId),
				...queueState.sent,
			]),
		[queueState],
	);
	const shown = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return (entries ?? []).filter((entry) => {
			if (view === "waiting" && hidden.has(entryId(entry))) return false;
			if (!needle) return true;
			const text =
				entry.is === "item"
					? `${entry.item.ask.ask} ${entry.item.ask.why} ${entry.item.task?.key ?? ""}`
					: `${entry.hold.task.title} ${entry.hold.task.key} ${entry.hold.hold.reason}`;
			return text.toLowerCase().includes(needle);
		});
	}, [entries, hidden, query, view]);
	const groups = useMemo(() => sections(shown, view), [shown, view]);
	const visible = useMemo(
		() => groups.flatMap((group) => group.entries),
		[groups],
	);
	visibleRef.current = visible;

	let index = visible.findIndex((entry) => entryId(entry) === selected);
	if (index < 0 && visible.length)
		index = Math.min(lastIndex.current, visible.length - 1);
	if (index >= 0) lastIndex.current = index;
	const focused = index >= 0 ? visible[index]! : null;

	const select = (at: number) => {
		const entry = visible[Math.max(0, Math.min(at, visible.length - 1))];
		if (entry) setSelected(entryId(entry));
	};

	const keyMap: Record<string, () => void> = {
		j: () => select(index + 1),
		k: () => select(index - 1),
		arrowdown: () => select(index + 1),
		arrowup: () => select(index - 1),
		"/": () => filterRef.current?.focus(),
		u: () => {
			const back = queue.undo();
			if (back) setSelected(back);
		},
		"shift+k": () => focused && actions.run(focused, { do: "step", by: -1 }),
	};
	// With the card's box open, a stray key must not answer and drop the text.
	if (focused && actions.stateOf(entryId(focused)).box === null)
		for (const key of cardKeys(focused))
			keyMap[key.key] = () => void actions.run(focused, key.command);
	useKeys(keyMap);

	const counts = read.data?.counts;
	const projects = overview.data?.projects ?? [];
	const header = (
		<div className="obt-inbox-head">
			{!compact && (
				<div className="obt-segment" role="group" aria-label="Inbox view">
					<button
						type="button"
						aria-pressed={view === "waiting"}
						onClick={() =>
							navigate.toPluginPanel("tasks", { subPath: paths.inbox() })
						}
					>
						Waiting{counts ? ` ${counts.waiting}` : ""}
					</button>
					<button
						type="button"
						aria-pressed={view === "answered"}
						onClick={() =>
							navigate.toPluginPanel("tasks", { subPath: paths.answered() })
						}
					>
						Answered
					</button>
				</div>
			)}
			<label className="obt-filter">
				<I name="Search" size={12} />
				<input
					ref={filterRef}
					value={query}
					placeholder="Filter"
					aria-label="Filter the inbox"
					onChange={(event) => setQuery(event.target.value)}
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
			{!fixedProject && projects.length > 1 && (
				<select
					className="obt-select"
					aria-label="Project"
					value={projectId ?? ""}
					onChange={(event) => setProjectId(event.target.value || null)}
				>
					<option value="">All projects</option>
					{projects.map((project) => (
						<option key={project.projectId} value={project.projectId}>
							{project.name}
						</option>
					))}
				</select>
			)}
			{counts && counts.snoozed > 0 && view === "waiting" && (
				<span className="obt-muted obt-small">{counts.snoozed} snoozed</span>
			)}
		</div>
	);

	if (read.error && !read.data)
		return (
			<div ref={frame} className="obt-inbox">
				{header}
				<ErrorNotice
					error={read.error}
					retry={() => void read.refetch()}
					title="Couldn't read the Inbox"
				/>
			</div>
		);
	if (!read.data)
		return (
			<div ref={frame} className="obt-inbox">
				{header}
				<Loading text="Reading the Inbox…" />
			</div>
		);

	const list = (
		<div
			className="obt-inbox-list"
			role="list"
			aria-label={view === "answered" ? "Answered items" : "Waiting on you"}
		>
			{groups.map((group) => (
				<section key={group.id} className="obt-band" aria-label={group.title}>
					<h3 className="obt-band-title">
						<span>{group.title}</span>
						<span className="obt-muted obt-mono">{group.entries.length}</span>
						<span className="obt-grow" />
						<span className="obt-muted obt-small">{group.hint}</span>
					</h3>
					{group.entries.map((entry) => {
						const id = entryId(entry);
						const isFocused = focused !== null && entryId(focused) === id;
						return (
							<div role="listitem" key={id}>
								<Row
									entry={entry}
									now={now}
									selected={isFocused}
									onSelect={() => setSelected(id)}
								/>
								{inline && isFocused && (
									<EntryCard
										entry={entry}
										actions={actions}
										now={now}
										compact
									/>
								)}
							</div>
						);
					})}
				</section>
			))}
			{!visible.length && (
				<Empty
					title={
						view === "answered"
							? "Nothing answered yet"
							: query
								? "Nothing matches"
								: "Nothing waits on you"
					}
				>
					{view === "waiting" &&
						!query &&
						"Agents file items here when they need you. Press g b to look at the board."}
				</Empty>
			)}
		</div>
	);

	return (
		<div
			ref={frame}
			className={`obt-inbox ${inline ? "obt-inbox-compact" : "obt-inbox-wide"}`}
		>
			{header}
			<UndoBar actions={actions} />
			{inline ? (
				list
			) : (
				<div className="obt-inbox-split">
					{list}
					<div className="obt-inbox-card" aria-label="Selected card">
						{focused ? (
							<EntryCard
								key={entryId(focused)}
								entry={focused}
								actions={actions}
								now={now}
							/>
						) : (
							<Empty title="No card selected" />
						)}
					</div>
				</div>
			)}
			<CardFooter entry={focused} canUndo={queueState.pending.length > 0} />
		</div>
	);
}
