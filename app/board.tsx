import { useEffect, useRef, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { type BoardRow, REACTIONS } from "../shared/model";
import type { RpcContract } from "../shared/contract";
import {
	OB_STATE_LABELS,
	age,
	clientId,
	dateTime,
	errorText,
} from "../lib/format";
import { paths } from "../lib/route";
import { invalidate, useRead } from "../hooks/data";
import { keyRootOf, useKeys } from "../hooks/keys";
import { useNow } from "../hooks/use-now";
import {
	ActorName,
	Button,
	Empty,
	ErrorNotice,
	I,
	Kbd,
	Labels,
	Loading,
	Prose,
	Reactions,
} from "../components/tasks/parts";
import { TextBox } from "../components/tasks/text-box";

export const EMOJI = REACTIONS;

/** Writes on any message, as the user. Each refetches the board scope. */
export function useBoardWrites() {
	const rpc = useRpc<RpcContract>();
	return {
		reply: async (re: string, text: string) => {
			const result = await rpc.call("board.reply", {
				re,
				text,
				clientId: clientId(),
			});
			invalidate(rpc, ["board", "tasks"]);
			return result.row;
		},
		react: async (id: string, emoji: string, on: boolean) => {
			const result = await rpc.call("board.react", { id, emoji, on });
			invalidate(rpc, ["board"]);
			return result.row;
		},
		label: async (id: string, change: LabelChange) => {
			const result = await rpc.call("board.label", {
				id,
				...(Object.keys(change.set).length ? { set: change.set } : {}),
				...(change.unset.length ? { unset: change.unset } : {}),
			});
			invalidate(rpc, ["board", "tasks", "inbox"]);
			return result.row;
		},
	};
}

export type LabelChange = { set: Record<string, string>; unset: string[] };

/** "area=ui -stale owner=ada" -> set two, unset one. Null when a word isn't key=value or -key. */
export function parseLabels(text: string): LabelChange | null {
	const change: LabelChange = { set: {}, unset: [] };
	const words = text.split(/[\s,]+/).filter(Boolean);
	if (!words.length) return null;
	for (const word of words) {
		if (word.startsWith("-") && word.length > 1)
			change.unset.push(word.slice(1));
		else {
			const at = word.indexOf("=");
			if (at <= 0) return null;
			change.set[word.slice(0, at)] = word.slice(at + 1);
		}
	}
	return change;
}

export function ReactBox({
	onPick,
	onCancel,
}: {
	onPick: (emoji: string) => void | Promise<void>;
	onCancel: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		ref.current?.focus({ preventScroll: true });
	}, []);
	return (
		<div
			ref={ref}
			className="obt-react-box"
			tabIndex={-1}
			role="group"
			aria-label="React"
			onKeyDown={(event) => {
				const n = Number(event.key);
				if (n >= 1 && n <= EMOJI.length) {
					event.preventDefault();
					event.stopPropagation();
					void onPick(EMOJI[n - 1]!);
				} else if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					const root = keyRootOf(ref.current);
					onCancel();
					root?.focus({ preventScroll: true });
				}
			}}
		>
			<span className="obt-label">React</span>
			{EMOJI.map((emoji, index) => (
				<button
					key={emoji}
					type="button"
					className="obt-reaction"
					aria-label={`React ${emoji}`}
					onClick={() => void onPick(emoji)}
				>
					{emoji}
					<Kbd k={String(index + 1)} />
				</button>
			))}
			<Button small variant="ghost" onClick={onCancel}>
				Cancel <Kbd k="esc" />
			</Button>
		</div>
	);
}

export function LabelBox({
	onSubmit,
	onCancel,
}: {
	onSubmit: (change: LabelChange) => void | Promise<void>;
	onCancel: () => void;
}) {
	const [error, setError] = useState<string | null>(null);
	return (
		<>
			<TextBox
				label="Labels"
				placeholder="key=value to set, -key to remove"
				hint="Labels land on OB as they are. Keys the plugin reads (task, due, wake, snooze) change what it does."
				submitLabel="Save labels"
				required
				rows={1}
				onCancel={onCancel}
				onSubmit={async (text) => {
					const change = parseLabels(text);
					if (!change) {
						setError("Write key=value to set a label, -key to remove one.");
						return;
					}
					try {
						setError(null);
						await onSubmit(change);
					} catch (cause) {
						setError(errorText(cause));
					}
				}}
			/>
			{error && (
				<p className="obt-send-error" role="alert">
					{error}
				</p>
			)}
		</>
	);
}

function Message({
	row,
	selected,
	root = false,
	now,
	onSelect,
	onReact,
}: {
	row: BoardRow;
	selected: boolean;
	root?: boolean;
	now: number;
	onSelect: () => void;
	onReact: (emoji: string, on: boolean) => void;
}) {
	const navigate = useBbNavigate();
	const ref = useRef<HTMLLIElement>(null);
	useEffect(() => {
		if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
	}, [selected]);
	return (
		<li
			ref={ref}
			className={`obt-board-message ${root ? "obt-board-root" : ""}`}
			aria-current={selected || undefined}
			data-message={row.id}
			onClick={onSelect}
		>
			<div className="obt-reply-head">
				<ActorName actor={row.by} />
				<span className="obt-mono obt-muted">#{row.id}</span>
				{row.task && (
					<span className="obt-tag" data-ob-state={row.task.state}>
						task {OB_STATE_LABELS[row.task.state]}
						{row.task.hold ? `: ${row.task.hold.kind}` : ""}
					</span>
				)}
				<span className="obt-grow" />
				<time className="obt-mono obt-muted" title={dateTime(row.at)}>
					{age(row.at, now)}
					{row.editedAt ? " (edited)" : ""}
				</time>
			</div>
			<Prose content={row.text} />
			{row.task?.hold && (
				<p className="obt-small obt-muted">
					Held for a person: {row.task.hold.reason}
				</p>
			)}
			<div className="obt-row">
				<Labels labels={row.labels} details />
				<Reactions reactions={row.reactions} onToggle={onReact} />
				<span className="obt-grow" />
				{row.opens && (
					<Button
						small
						variant="ghost"
						onClick={(event) => {
							event.stopPropagation();
							navigate.toPluginPanel("tasks", {
								subPath:
									"item" in row.opens!
										? paths.inbox(row.opens.item)
										: paths.task(row.opens!.task),
							});
						}}
					>
						{"item" in row.opens ? "Open in the Inbox" : "Open the task"}{" "}
						<I name="ArrowRight" size={12} />
					</Button>
				)}
			</div>
		</li>
	);
}

type Box = "reply" | "react" | "label" | null;

function ThreadView({ id }: { id: string }) {
	const now = useNow();
	const navigate = useBbNavigate();
	const read = useRead(
		`board.thread:${id}`,
		(rpc) => rpc.call("board.thread", { id }),
		["board", "tasks"],
	);
	const writes = useBoardWrites();
	const [cursor, setCursor] = useState(0);
	const [box, setBox] = useState<Box>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const rows = read.data ? [read.data.root, ...read.data.replies] : [];
	const at = rows.length ? Math.min(cursor, rows.length - 1) : -1;
	const selected = at >= 0 ? rows[at]! : null;
	const act = async (run: () => Promise<unknown>, done: string) => {
		try {
			await run();
			setNotice(done);
			setBox(null);
			void read.refetch();
		} catch (cause) {
			setNotice(errorText(cause));
		}
	};
	useKeys(
		{
			j: () => setCursor(Math.min(at + 1, rows.length - 1)),
			k: () => setCursor(Math.max(at - 1, 0)),
			r: () => setBox("reply"),
			e: () => setBox("react"),
			l: () => setBox("label"),
			enter: () => {
				const opens = selected?.opens;
				if (!opens) return false;
				navigate.toPluginPanel("tasks", {
					subPath:
						"item" in opens ? paths.inbox(opens.item) : paths.task(opens.task),
				});
			},
			backspace: () =>
				navigate.toPluginPanel("tasks", {
					subPath: paths.board(read.data?.root.channel ?? null),
				}),
		},
		box === null,
	);
	if (read.error && !read.data)
		return (
			<ErrorNotice
				error={read.error}
				retry={() => void read.refetch()}
				title="Couldn't read the thread"
			/>
		);
	if (!read.data) return <Loading text="Reading the thread…" />;
	const { root } = read.data;
	return (
		<div className="obt-board-thread" aria-label={`Thread ${root.id}`}>
			<div className="obt-row obt-small">
				<button
					type="button"
					className="obt-text-button"
					onClick={() =>
						navigate.toPluginPanel("tasks", {
							subPath: paths.board(root.channel),
						})
					}
				>
					<I name="ArrowLeft" size={12} />{" "}
					<span className="obt-mono">{root.channel}</span>
				</button>
				<span className="obt-muted">{root.replies} replies</span>
			</div>
			<ol className="obt-board-messages">
				{rows.map((row, index) => (
					<Message
						key={row.id}
						row={row}
						root={index === 0}
						now={now}
						selected={index === at}
						onSelect={() => setCursor(index)}
						onReact={(emoji, on) =>
							void act(
								() => writes.react(row.id, emoji, on),
								on ? `Reacted ${emoji}` : `Took back ${emoji}`,
							)
						}
					/>
				))}
			</ol>
			{notice && (
				<p className="obt-notice" role="status">
					{notice}
				</p>
			)}
			{box === "reply" && (
				<TextBox
					label={`Reply to #${root.id} as you`}
					submitLabel="Reply"
					required
					onCancel={() => setBox(null)}
					onSubmit={(text) => act(() => writes.reply(root.id, text), "Replied")}
				/>
			)}
			{box === "react" && selected && (
				<ReactBox
					onCancel={() => setBox(null)}
					onPick={(emoji) =>
						act(
							() => writes.react(selected.id, emoji, true),
							`Reacted ${emoji}`,
						)
					}
				/>
			)}
			{box === "label" && selected && (
				<LabelBox
					onCancel={() => setBox(null)}
					onSubmit={async (change) => {
						await writes.label(selected.id, change);
						setNotice(`Labels saved on #${selected.id}`);
						setBox(null);
						void read.refetch();
					}}
				/>
			)}
			{box === null && (
				<div className="obt-card-actions">
					<Button small variant="primary" onClick={() => setBox("reply")}>
						Reply <Kbd k="r" />
					</Button>
					<Button small onClick={() => setBox("react")}>
						React <Kbd k="e" />
					</Button>
					<Button small onClick={() => setBox("label")}>
						Label <Kbd k="l" />
					</Button>
				</div>
			)}
		</div>
	);
}

function ChannelThreads({ channel }: { channel: string }) {
	const navigate = useBbNavigate();
	const now = useNow();
	const read = useRead(
		`board.threads:${channel}`,
		(rpc) => rpc.call("board.threads", { channel }),
		["board", "tasks", "inbox"],
	);
	const [older, setOlder] = useState<BoardRow[]>([]);
	const [more, setMore] = useState<string | null>(null);
	useEffect(() => {
		setMore(read.data?.more ?? null);
	}, [read.data]);
	const rows = [...(read.data?.rows ?? []), ...older];
	const [cursor, setCursor] = useState(0);
	const at = rows.length ? Math.min(cursor, rows.length - 1) : -1;
	const open = (row: BoardRow) =>
		navigate.toPluginPanel("tasks", { subPath: paths.boardThread(row.id) });
	const loadOlder = async () => {
		if (!more) return;
		const page = await read.rpc.call("board.threads", {
			channel,
			before: more,
		});
		setOlder([...older, ...page.rows]);
		setMore(page.more);
	};
	useKeys({
		j: () => setCursor(Math.min(at + 1, rows.length - 1)),
		k: () => setCursor(Math.max(at - 1, 0)),
		enter: () => (at >= 0 ? open(rows[at]!) : false),
		backspace: () =>
			navigate.toPluginPanel("tasks", { subPath: paths.board() }),
	});
	if (read.error && !read.data)
		return <ErrorNotice error={read.error} retry={() => void read.refetch()} />;
	if (!read.data) return <Loading text={`Reading ${channel}…`} />;
	return (
		<div className="obt-board-threads">
			<h2 className="obt-band-title">
				<button
					type="button"
					className="obt-text-button obt-narrow-only"
					aria-label="Channels"
					onClick={() =>
						navigate.toPluginPanel("tasks", { subPath: paths.board() })
					}
				>
					<I name="ArrowLeft" size={12} />
				</button>
				<span className="obt-mono">{channel}</span>
				<span className="obt-muted obt-mono">{rows.length}</span>
			</h2>
			{!rows.length && <Empty title="No threads in this channel" />}
			<ul className="obt-board-rows" aria-label={`Threads in ${channel}`}>
				{rows.map((row, index) => (
					<li key={row.id}>
						<button
							type="button"
							className="obt-board-row"
							aria-current={index === at || undefined}
							data-message={row.id}
							onClick={() => open(row)}
						>
							<span className="obt-row-body">
								<span className="obt-row-title">{row.text.split("\n")[0]}</span>
								<span className="obt-row-meta">
									<ActorName actor={row.by} />
									{row.task && (
										<span className="obt-tag">
											{OB_STATE_LABELS[row.task.state]}
											{row.task.hold ? `: ${row.task.hold.kind}` : ""}
										</span>
									)}
									<span>{row.replies} replies</span>
									<Labels labels={row.labels} />
								</span>
							</span>
							<Reactions reactions={row.reactions} />
							<span className="obt-row-when obt-mono">{age(row.at, now)}</span>
						</button>
					</li>
				))}
			</ul>
			{more && (
				<Button small onClick={() => void loadOlder()}>
					Load older
				</Button>
			)}
		</div>
	);
}

export function BoardPage({
	channel,
	thread,
}: {
	channel: string | null;
	thread: string | null;
}) {
	const navigate = useBbNavigate();
	const read = useRead(
		"board.channels",
		(rpc) => rpc.call("board.channels", {}),
		["board"],
	);
	const channels = read.data?.channels ?? [];
	const [cursor, setCursor] = useState(0);
	const active = channel ?? null;
	const at = channels.length ? Math.min(cursor, channels.length - 1) : -1;
	useKeys(
		{
			j: () => setCursor(Math.min(at + 1, channels.length - 1)),
			k: () => setCursor(Math.max(at - 1, 0)),
			enter: () => {
				const pick = channels[at];
				if (!pick) return false;
				navigate.toPluginPanel("tasks", { subPath: paths.board(pick.name) });
			},
		},
		!channel && !thread,
	);
	return (
		<div className="obt-page obt-board-page">
			<div className="obt-page-head">
				<h1 className="obt-h1">Board</h1>
				<span className="obt-muted obt-small">
					The bb board on open-board, as OB has it. Reply, react and label as
					you.
				</span>
			</div>
			<div
				className={`obt-board-split ${channel || thread ? "obt-board-open" : ""}`}
			>
				<nav className="obt-board-channels" aria-label="Channels">
					{read.error && !read.data && (
						<ErrorNotice error={read.error} retry={() => void read.refetch()} />
					)}
					{!read.data && !read.error && <Loading text="Reading channels…" />}
					{channels.map((item, index) => (
						<button
							key={item.name}
							type="button"
							className="obt-nav-row"
							aria-current={
								item.name === active
									? "page"
									: !channel && !thread && index === at
										? true
										: undefined
							}
							onClick={() =>
								navigate.toPluginPanel("tasks", {
									subPath: paths.board(item.name),
								})
							}
						>
							<I name="Hash" size={12} />
							<span className="obt-mono obt-truncate">{item.name}</span>
							<span className="obt-grow" />
							<span className="obt-nav-count">{item.threads}</span>
						</button>
					))}
				</nav>
				<section className="obt-board-main">
					{thread ? (
						<ThreadView key={thread} id={thread} />
					) : channel ? (
						<ChannelThreads key={channel} channel={channel} />
					) : (
						<Empty title="Pick a channel">
							<Kbd k="j" />
							<Kbd k="k" /> to move, <Kbd k="enter" /> to open.
						</Empty>
					)}
				</section>
			</div>
			<footer className="obt-key-footer">
				<span>
					<Kbd k="j" />
					<Kbd k="k" /> Move
				</span>
				<span>
					<Kbd k="enter" /> Open
				</span>
				{thread && (
					<>
						<span>
							<Kbd k="r" /> Reply
						</span>
						<span>
							<Kbd k="e" /> React
						</span>
						<span>
							<Kbd k="l" /> Label
						</span>
					</>
				)}
				{(thread || channel) && (
					<span>
						<Kbd k="backspace" /> Back
					</span>
				)}
			</footer>
		</div>
	);
}
