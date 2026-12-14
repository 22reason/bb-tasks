import { useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { TaskDetail, TimelineEntry } from "../shared/model";
import {
	GLYPH_LABELS,
	OB_STATE_LABELS,
	answerId,
	dateTime,
	deliveryText,
	errorText,
	splitLabels,
	time,
} from "../lib/format";
import { paths } from "../lib/route";
import { invalidate, useRead } from "../hooks/data";
import { useKeys } from "../hooks/keys";
import { useNow } from "../hooks/use-now";
import {
	ActorName,
	Button,
	Disclosure,
	Empty,
	ErrorNotice,
	Glyph,
	I,
	Kbd,
	LabelChips,
	Labels,
	Loading,
	ProjectChip,
	Prose,
	Reactions,
	StatusChip,
} from "../components/tasks/parts";
import { ItemCard, useCardActions } from "../components/tasks/card";
import { Materials } from "../components/materials/materials";
import { TextBox } from "../components/tasks/text-box";
import { LabelBox, ReactBox, useBoardWrites } from "./board";
import { UndoBar } from "./inbox";
import { threadToOpen } from "./tasks";
import { QueueChip, QueueWaits, TaskHistoryView } from "../components/tasks/queue-wait";

const KEY_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;

function Entry({
	entry,
	onReact,
}: {
	entry: TimelineEntry;
	onReact: (id: string, emoji: string, on: boolean) => void;
}) {
	if (entry.is === "event")
		return (
			<li className="obt-event" data-event={entry.type}>
				<Glyph kind="idle" size={10} />
				<span>
					<ActorName actor={entry.by} /> {entry.text}
				</span>
				<span className="obt-grow" />
				<time
					className="obt-mono obt-muted"
					dateTime={new Date(entry.at).toISOString()}
				>
					{time(entry.at)}
				</time>
			</li>
		);
	return (
		<li
			className={`obt-reply ${entry.by.is === "user" ? "obt-reply-you" : ""}`}
			data-reply={entry.messageId}
		>
			<div className="obt-reply-head">
				<ActorName actor={entry.by} />
				{entry.outcome && (
					<span className="obt-outcome-tag">{entry.outcome}</span>
				)}
				{entry.answer && (
					<span className="obt-tag">Answer: {entry.answer.action}</span>
				)}
				<span className="obt-grow" />
				<time
					className="obt-mono obt-muted"
					dateTime={new Date(entry.at).toISOString()}
					title={dateTime(entry.at)}
				>
					{time(entry.at)}
				</time>
			</div>
			<Prose content={entry.text} />
			{entry.delivery && (
				<p
					className={`obt-small ${entry.delivery.status === "failed" ? "obt-bad" : "obt-muted"}`}
				>
					{deliveryText(entry.delivery)}
				</p>
			)}
			<div className="obt-row">
				<Labels labels={entry.labels} />
				<Reactions
					reactions={entry.reactions}
					onToggle={(emoji, on) => onReact(entry.messageId, emoji, on)}
				/>
			</div>
		</li>
	);
}

type Box = "message" | "cancel" | "react" | "label" | null;

export function TaskPage({ taskRef }: { taskRef: string }) {
	const navigate = useBbNavigate();
	const now = useNow();
	const byKey = KEY_PATTERN.test(taskRef);
	const read = useRead<TaskDetail>(
		`task:${taskRef}`,
		(rpc) => rpc.call("tasks.get", byKey ? { key: taskRef } : { id: taskRef }),
		["tasks", "inbox"],
	);
	const detail = read.data;
	const root = useRead(
		`board.thread:${detail?.task.id ?? ""}`,
		(rpc) => rpc.call("board.thread", { id: detail!.task.id }),
		["board", "tasks"],
		{ enabled: !!detail },
	);
	const [box, setBox] = useState<Box>(null);
	const [showPrompt, setShowPrompt] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const actions = useCardActions();
	const writes = useBoardWrites();

	const task = detail?.task;
	const closed = task
		? ["done", "failed", "cancelled"].includes(task.status.is)
		: true;
	const refreshSummary = async () => {
		if (!task) return;
		try {
			const { queued } = await read.rpc.call("tasks.refreshSummary", {
				id: task.id,
			});
			setNotice(
				queued
					? "Summary refresh queued"
					: "Summaries are off; turn them on in Setup",
			);
		} catch (cause) {
			setNotice(errorText(cause));
		}
	};
	const react = async (id: string, emoji: string, on: boolean) => {
		await writes.react(id, emoji, on);
		void root.refetch();
		void read.refetch();
	};
	useKeys(
		{
			m: () => (closed ? false : setBox("message")),
			"shift+x": () => (closed ? false : setBox("cancel")),
			p: () => (detail?.prompt ? setShowPrompt((shown) => !shown) : false),
			"shift+s": () => void refreshSummary(),
			e: () => setBox("react"),
			l: () => setBox("label"),
			o: () => {
				const thread = task ? threadToOpen(task) : null;
				if (!thread) return false;
				navigate.toThread(thread);
			},
			u: () => (actions.queue.undo() ? undefined : false),
		},
		!!detail && box === null,
	);

	if (read.error && !detail)
		return (
			<div className="obt-page">
				<ErrorNotice
					error={read.error}
					retry={() => void read.refetch()}
					title={`Couldn't read ${taskRef}`}
				/>
			</div>
		);
	if (!detail || !task) return <Loading text={`Reading ${taskRef}…`} />;

	const send = async (run: () => Promise<unknown>, done: string) => {
		setBusy(true);
		try {
			await run();
			setBox(null);
			setNotice(done);
			invalidate(read.rpc, ["tasks", "inbox"]);
		} catch (cause) {
			setNotice(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	// Answers wait UNDO_MS like in the Inbox: hide them while held or in flight.
	const answering = new Set([
		...actions.queueState.pending.map((pending) => pending.entryId),
		...actions.queueState.sent,
	]);
	const openItems = detail.items.filter(
		(item) => item.status.is === "waiting" && !answering.has(item.id),
	);
	const otherItems = detail.items.filter(
		(item) => item.status.is !== "waiting",
	);
	return (
		<div className="obt-page obt-task-page">
			<UndoBar actions={actions} />
			<header className="obt-task-head">
				<div className="obt-task-head-top">
					<div className="obt-meta">
						<ProjectChip project={task.project} label={task.key} />
						<StatusChip status={task.status} />
						<span className="obt-meta-owner" title="Owner">
							<I name="Bot" size={12} />
							<ActorName actor={task.owner} />
						</span>
					</div>
					<Button
						small
						variant="ghost"
						onClick={() =>
							navigate.toPluginPanel("tasks", {
								subPath: paths.boardThread(task.id),
							})
						}
					>
						<I name="Hash" size={12} /> On the board
					</Button>
				</div>
				<h1 className="obt-h1">{task.title}</h1>
				<div className="obt-row obt-wrap obt-task-labels">
					{root.data && (
						<>
							<Labels labels={root.data.root.labels} />
							<Reactions
								reactions={root.data.root.reactions}
								onToggle={(emoji, on) => void react(task.id, emoji, on)}
							/>
						</>
					)}
					<Disclosure>
						<span className="obt-small">
							<span className="obt-muted">OB state </span>
							<span className="obt-mono">{OB_STATE_LABELS[task.state]}</span>
						</span>
						{root.data && (
							<LabelChips
								labels={splitLabels(root.data.root.labels).internal}
							/>
						)}
					</Disclosure>
				</div>
			</header>

			{notice && (
				<p className="obt-notice" role="status">
					{notice}
				</p>
			)}

			<div className="obt-task-grid">
				<main className="obt-task-main">
					{detail.summary && (
						<section className="obt-section" aria-label="Summary">
							<h2 className="obt-label">
								Summary{" "}
								<span className="obt-muted obt-mono">
									{time(detail.summary.at)}
								</span>
							</h2>
							<Prose content={detail.summary.text} />
						</section>
					)}
					{detail.description && (
						<section className="obt-section" aria-label="Description">
							<h2 className="obt-label">Description</h2>
							<Prose content={detail.description} />
						</section>
					)}
					{(detail.materials ?? []).length > 0 && (
						<div className="obt-section">
							<Materials materials={detail.materials} />
						</div>
					)}
					{detail.prompt && (
						<section className="obt-section" aria-label="Original prompt">
							<Button
								small
								variant="ghost"
								aria-expanded={showPrompt}
								onClick={() => setShowPrompt(!showPrompt)}
							>
								<I
									name={showPrompt ? "ChevronDown" : "ChevronRight"}
									size={12}
								/>
								Original prompt <Kbd k="p" />
							</Button>
							{showPrompt && (
								<div className="obt-paper">
									<Prose content={detail.prompt.text} />
								</div>
							)}
						</section>
					)}
					{openItems.length > 0 && (
						<section className="obt-section" aria-label="Waiting on you">
							<h2 className="obt-label">Waiting on you</h2>
							{openItems.map((item) => (
								<ItemCard
									key={item.id}
									item={item}
									actions={actions}
									now={now}
									compact
								/>
							))}
						</section>
					)}
					<section className="obt-section" aria-label="Thread">
						<h2 className="obt-label">Thread</h2>
						{detail.timeline.length ? (
							<ol className="obt-timeline">
								{detail.timeline.map((entry) => (
									<Entry
										key={entry.is === "reply" ? entry.messageId : entry.cursor}
										entry={entry}
										onReact={(id, emoji, on) => void react(id, emoji, on)}
									/>
								))}
							</ol>
						) : (
							<Empty title="No replies yet" />
						)}
					</section>
					{box === "message" && (
						<TextBox
							label={`Message to ${task.key}'s owner`}
							hint="Posts a reply on the task as you. The notifier delivers it to the orchestrator."
							submitLabel="Send"
							required
							busy={busy}
							onCancel={() => setBox(null)}
							onSubmit={(text) =>
								send(
									async () => {
										// The same message sent again after a failure keeps its id.
										const once = answerId(task.id, { message: text });
										await read.rpc.call("tasks.message", {
											id: task.id,
											text,
											clientId: once.id,
										});
										once.sent();
									},
									"Message sent",
								)
							}
						/>
					)}
					{box === "cancel" && (
						<TextBox
							label={`Cancel ${task.key}? Say why`}
							placeholder="Optional. The owner reads this."
							submitLabel="Cancel task"
							busy={busy}
							maxLength={480}
							rows={2}
							onCancel={() => setBox(null)}
							onSubmit={(reason) =>
								send(
									async () => {
										const once = answerId(task.id, { cancel: reason });
										await read.rpc.call("tasks.cancel", {
											id: task.id,
											...(reason ? { reason } : {}),
											clientId: once.id,
										});
										once.sent();
									},
									`${task.key} cancelled`,
								)
							}
						/>
					)}
					{box === "react" && (
						<ReactBox
							onCancel={() => setBox(null)}
							onPick={async (emoji) => {
								setBox(null);
								await react(task.id, emoji, true);
							}}
						/>
					)}
					{box === "label" && (
						<LabelBox
							onCancel={() => setBox(null)}
							onSubmit={async (change) => {
								await writes.label(task.id, change);
								setBox(null);
								void root.refetch();
							}}
						/>
					)}
					{box === null && (
						<div className="obt-card-actions">
							{!closed && (
								<Button
									small
									variant="primary"
									onClick={() => setBox("message")}
								>
									Message <Kbd k="m" />
								</Button>
							)}
							<Button small onClick={() => setBox("react")}>
								React <Kbd k="e" />
							</Button>
							<Button small onClick={() => setBox("label")}>
								Label <Kbd k="l" />
							</Button>
							<Button small onClick={() => void refreshSummary()}>
								Refresh summary <Kbd k="shift+s" />
							</Button>
							{!closed && (
								<Button small variant="danger" onClick={() => setBox("cancel")}>
									Cancel task <Kbd k="shift+x" />
								</Button>
							)}
						</div>
					)}
				</main>
				<aside className="obt-task-side">
					<QueueWaits threads={task.threads} />
					<section className="obt-section" aria-label="Threads">
						<h2 className="obt-label">bb threads</h2>
						{task.threads.length ? (
							task.threads.map((thread) => (
								<button
									key={thread.thread}
									type="button"
									className="obt-thread-line"
									onClick={() => navigate.toThread(thread.thread)}
									title={GLYPH_LABELS[thread.glyph]}
								>
									<Glyph kind={thread.glyph} />
									<span className="obt-truncate">{thread.title}</span>
									<span className="obt-grow" />
									<QueueChip thread={thread.thread} />
									<span className="obt-muted obt-small">{thread.as}</span>
								</button>
							))
						) : (
							<p className="obt-muted obt-small">No thread linked yet.</p>
						)}
						<p className="obt-small obt-muted obt-key-hint">
							<Kbd k="o" /> opens the worker
						</p>
					</section>
					<section className="obt-section" aria-label="Needs">
						<h2 className="obt-label">Needs</h2>
						{task.needs.length ? (
							<ul className="obt-needs">
								{task.needs.map((need) =>
									need.is === "item" ? (
										<li key={need.id}>
											<button
												type="button"
												className="obt-text-button"
												onClick={() =>
													navigate.toPluginPanel("tasks", {
														subPath:
															need.status === "waiting"
																? paths.inbox(need.id)
																: paths.answered(need.id),
													})
												}
											>
												<Glyph
													kind={
														need.status === "waiting"
															? "needs"
															: need.status === "dismissed"
																? "cancelled"
																: "ok"
													}
													size={12}
												/>
												{need.ask}
											</button>
										</li>
									) : (
										<li key={need.id}>
											<button
												type="button"
												className="obt-text-button"
												onClick={() =>
													navigate.toPluginPanel("tasks", {
														subPath: paths.task(need.key),
													})
												}
											>
												<span className="obt-mono">{need.key}</span>{" "}
												{need.title}
												<span className="obt-muted obt-small">
													{" "}
													{OB_STATE_LABELS[need.state]}
												</span>
											</button>
										</li>
									),
								)}
							</ul>
						) : (
							<p className="obt-muted obt-small">Waits on nothing.</p>
						)}
						{task.status.is === "waiting_on_dismissed" && (
							<p className="obt-small obt-bad">
								You dismissed an item this task needs. Its owner has to re-plan.
							</p>
						)}
					</section>
					{otherItems.length > 0 && (
						<section className="obt-section" aria-label="Answered items">
							<h2 className="obt-label">Answered items</h2>
							<ul className="obt-needs">
								{otherItems.map((item) => (
									<li key={item.id}>
										<button
											type="button"
											className="obt-text-button"
											onClick={() =>
												navigate.toPluginPanel("tasks", {
													subPath: paths.answered(item.id),
												})
											}
										>
											{item.ask.ask}
										</button>
									</li>
								))}
							</ul>
						</section>
					)}
					<TaskHistoryView history={detail.history} />
					{detail.outcomes.length > 0 && (
						<section className="obt-section" aria-label="Outcomes">
							<h2 className="obt-label">Outcomes</h2>
							<ul className="obt-outcomes">
								{detail.outcomes.map((outcome) => (
									<li key={outcome.messageId}>
										<span className="obt-outcome-tag">{outcome.kind}</span>
										<span className="obt-truncate">{outcome.text}</span>
										<span className="obt-mono obt-muted">
											{time(outcome.at)}
										</span>
									</li>
								))}
							</ul>
						</section>
					)}
				</aside>
			</div>
		</div>
	);
}
