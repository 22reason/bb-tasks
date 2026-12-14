import { useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { InboxEntry } from "../shared/model";
import { cardKeys, entryId } from "../lib/card";
import { paths } from "../lib/route";
import { useRead } from "../hooks/data";
import { KeyRoot, useKeys } from "../hooks/keys";
import { useNow } from "../hooks/use-now";
import {
	ActorName,
	Button,
	Empty,
	ErrorNotice,
	Glyph,
	I,
	Kbd,
	Loading,
	ProjectChip,
	StatusChip,
} from "../components/tasks/parts";
import { QueueChip, QueueWaits } from "../components/tasks/queue-wait";
import {
	CardFooter,
	EntryCard,
	useCardActions,
} from "../components/tasks/card";

function useForThread(threadId: string) {
	return useRead(
		`forThread:${threadId}`,
		(rpc) => rpc.call("tasks.forThread", { threadId }),
		["tasks", "inbox", "tree"],
	);
}

const ROLE_TEXT = {
	main: "This is Main.",
	orchestrator: "This thread orchestrates a project.",
	worker: "This thread works on a task.",
	owner: "This thread owns a task.",
	summarizer: "This thread writes task summaries.",
	other: "",
} as const;

export function TaskTab({ threadId }: ExperimentalThreadTabProps) {
	const navigate = useBbNavigate();
	const read = useForThread(threadId);
	return (
		<div className="obt-root obt-tab">
			{read.error && !read.data && (
				<ErrorNotice error={read.error} retry={() => void read.refetch()} />
			)}
			{!read.data && !read.error && <Loading text="Reading the task…" />}
			{read.data && (
				<>
					<QueueWaits threads={[{ thread: threadId, title: "this thread" }]} />
					{ROLE_TEXT[read.data.role] && (
						<p className="obt-small obt-muted">{ROLE_TEXT[read.data.role]}</p>
					)}
					{!read.data.tasks.length && (
						<Empty title="No task linked">
							Orchestrators link threads with a thread.&lt;id&gt; label on the
							task.
						</Empty>
					)}
					{read.data.tasks.map((task) => (
						<article
							key={task.id}
							className="obt-card obt-card-compact"
							aria-label={task.key}
						>
							<div className="obt-card-meta">
								<ProjectChip project={task.project} label={task.key} />
								<StatusChip status={task.status} />
								<span className="obt-grow" />
								<span className="obt-muted obt-small">
									owner <ActorName actor={task.owner} />
								</span>
							</div>
							<h2 className="obt-card-ask">{task.title}</h2>
							{task.last && (
								<p className="obt-small obt-muted">
									{task.last.outcome && (
										<span className="obt-outcome-tag">{task.last.outcome}</span>
									)}{" "}
									{task.last.text}
								</p>
							)}
							{task.threads.map((thread) => (
								<button
									key={thread.thread}
									type="button"
									className="obt-thread-line"
									onClick={() => navigate.toThread(thread.thread)}
								>
									<Glyph kind={thread.glyph} />
									<span className="obt-truncate">{thread.title}</span>
									<span className="obt-grow" />
									<QueueChip thread={thread.thread} />
									<span className="obt-muted obt-small">{thread.as}</span>
								</button>
							))}
							<Button
								small
								onClick={() =>
									navigate.toPluginPanel("tasks", {
										subPath: paths.task(task.key),
									})
								}
							>
								Open {task.key} <I name="ArrowRight" size={12} />
							</Button>
						</article>
					))}
				</>
			)}
		</div>
	);
}

function TabInbox({ entries }: { entries: InboxEntry[] }) {
	const now = useNow();
	const [selected, setSelected] = useState<string | null>(null);
	const actions = useCardActions();
	const hidden = new Set([
		...actions.queueState.pending.map((p) => p.entryId),
		...actions.queueState.sent,
	]);
	const shown = entries.filter((entry) => !hidden.has(entryId(entry)));
	const index = Math.max(
		0,
		shown.findIndex((entry) => entryId(entry) === selected),
	);
	const focused = shown[index] ?? null;
	const keyMap: Record<string, () => void> = {
		j: () => shown[index + 1] && setSelected(entryId(shown[index + 1]!)),
		k: () => shown[index - 1] && setSelected(entryId(shown[index - 1]!)),
		u: () => {
			const back = actions.queue.undo();
			if (back) setSelected(back);
		},
	};
	if (focused && actions.stateOf(entryId(focused)).box === null)
		for (const key of cardKeys(focused))
			keyMap[key.key] = () => void actions.run(focused, key.command);
	useKeys(keyMap);
	return (
		<>
			{actions.queueState.pending.length > 0 && (
				<div className="obt-undo" role="status">
					<span className="obt-truncate">
						Sending “{actions.queueState.pending.at(-1)!.words}”
					</span>
					<span className="obt-grow" />
					<Button small variant="ghost" onClick={() => actions.queue.undo()}>
						Undo <Kbd k="u" />
					</Button>
				</div>
			)}
			{!shown.length && <Empty title="Nothing from this thread waits on you" />}
			{shown.map((entry) => (
				<div
					key={entryId(entry)}
					onFocusCapture={() => setSelected(entryId(entry))}
					data-selected={focused === entry || undefined}
				>
					<EntryCard entry={entry} actions={actions} now={now} compact />
				</div>
			))}
			{focused && (
				<CardFooter
					entry={focused}
					canUndo={actions.queueState.pending.length > 0}
				/>
			)}
		</>
	);
}

export function InboxTab({ threadId }: ExperimentalThreadTabProps) {
	const read = useForThread(threadId);
	const entries: InboxEntry[] = (read.data?.items ?? [])
		.filter((item) => item.status.is === "waiting")
		.map((item) => ({ is: "item", item }));
	return (
		<KeyRoot
			className="obt-root obt-tab"
			label="Inbox for this thread"
			global={{}}
			autoFocus={false}
		>
			{read.error && !read.data && (
				<ErrorNotice error={read.error} retry={() => void read.refetch()} />
			)}
			{!read.data && !read.error && <Loading text="Reading items…" />}
			{read.data && <TabInbox entries={entries} />}
		</KeyRoot>
	);
}
