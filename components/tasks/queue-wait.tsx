// bb's dispatch queue on bb Tasks' surfaces (PER-5). A message bb holds for a thread shows its
// reason (host full with N of M and the host, or busy turn), when bb queued it and its age,
// ticking each second until bb accepts it. The server publishes `queue` on every change, so the
// row goes as soon as bb dispatches the message.
import { useEffect, useMemo, useState } from "react";
import type { ExperimentalThreadRowMetadataProps } from "@get-bb/plugin-sdk/app";
import type { TaskHistory, ThreadId } from "../../shared/contract";
import {
	duration,
	type QueueWait,
	reasonLabel,
	reasonText,
} from "../../shared/queue";
import { useRead } from "../../hooks/data";
import "./queue.css";

type QueueMap = ReadonlyMap<ThreadId, QueueWait[]>;

const EMPTY: QueueMap = new Map();

/** Every wait the server knows, by thread. One shared read for all rows on screen. */
export function useQueue(): QueueMap {
	const { data } = useRead("queue", (rpc) => rpc.call("queue.list", null), [
		"queue",
	]);
	return useMemo(() => {
		if (!data?.waits.length) return EMPTY;
		const map = new Map<ThreadId, QueueWait[]>();
		for (const wait of data.waits)
			map.set(wait.thread, [...(map.get(wait.thread) ?? []), wait]);
		return map;
	}, [data]);
}

/** Now, once a second while `on`. */
export function useTick(on: boolean): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!on) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [on]);
	return now;
}

const clock = (at: number) =>
	new Intl.DateTimeFormat(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).format(at);

function title(wait: QueueWait, now: number) {
	const why =
		wait.reason.is === "busy_turn"
			? "busy turn, the thread is still on its last turn"
			: wait.reason.is === "host_full"
				? `${reasonText(wait.reason)}, bb starts it when a thread on the host goes idle`
				: reasonText(wait.reason);
	return `Queued in bb: ${why}. Queued at ${clock(wait.queuedAt)}, waiting ${duration(now - wait.queuedAt)}.`;
}

/** A compact chip for a thread row: the oldest wait's reason and age. Nothing when none waits. */
export function QueueChip({
	thread,
	queue,
}: {
	thread: ThreadId;
	queue?: QueueMap;
}) {
	const all = useQueue();
	const waits = (queue ?? all).get(thread) ?? [];
	const now = useTick(waits.length > 0);
	const wait = waits[0];
	if (!wait) return null;
	return (
		<span
			className={`obt-queue-chip obt-queue-${wait.reason.is}`}
			title={title(wait, now)}
			data-queue={wait.reason.is}
		>
			<span className="obt-queue-dot" aria-hidden />
			{reasonLabel(wait.reason)}{" "}
			<span className="obt-queue-age">{duration(now - wait.queuedAt)}</span>
			{waits.length > 1 && (
				<span className="obt-queue-more">+{waits.length - 1}</span>
			)}
		</span>
	);
}

/** The task page section: every message waiting for one of the task's threads. */
export function QueueWaits({
	threads,
}: {
	threads: { thread: ThreadId; title: string }[];
}) {
	const queue = useQueue();
	const titles = new Map(threads.map((t) => [t.thread, t.title]));
	const waits = threads
		.flatMap((t) => queue.get(t.thread) ?? [])
		.sort((a, b) => a.queuedAt - b.queuedAt);
	const now = useTick(waits.length > 0);
	if (!waits.length) return null;
	const name = (
		thread: ThreadId | null,
		fallback: string | null | undefined,
	) => (thread ? (titles.get(thread) ?? fallback ?? thread) : null);
	return (
		<section className="obt-section obt-queue" aria-label="Queued in bb">
			<h2 className="obt-label">Queued in bb</h2>
			<ul className="obt-queue-list">
				{waits.map((wait) => (
					<li
						key={wait.id}
						className={`obt-queue-wait obt-queue-${wait.reason.is}`}
						data-queue={wait.reason.is}
					>
						<div className="obt-queue-line">
							<span className="obt-queue-dot" aria-hidden />
							<strong title={title(wait, now)}>
								{reasonText(wait.reason)}
							</strong>
							<span className="obt-queue-grow" />
							<span className="obt-queue-age" aria-label="Waiting for">
								{duration(now - wait.queuedAt)}
							</span>
						</div>
						<div className="obt-queue-meta">
							Queued{" "}
							<time dateTime={new Date(wait.queuedAt).toISOString()}>
								{clock(wait.queuedAt)}
							</time>
							{" · "}
							{wait.from ? `${name(wait.from, wait.fromTitle)} to ` : "to "}
							{name(wait.thread, wait.threadTitle)}
						</div>
					</li>
				))}
			</ul>
		</section>
	);
}

/** bb's sidebar rows: the same chip, from one read (useQueue) for every row on screen. */
export function QueueRowBadge({
	thread,
	data,
}: ExperimentalThreadRowMetadataProps<QueueMap>) {
	if (!data.get(thread.id)?.length) return null;
	return (
		<span className="obt-root obt-queue-root">
			<QueueChip thread={thread.id} queue={data} />
		</span>
	);
}

const REASON_WORDS = {
	host_full: "host full",
	busy_turn: "busy turn",
	other: "queued",
} as const;

/** The task's history: queue stops, child start, PR, merge, deploy and the final report. */
export function TaskHistoryView({
	history,
}: {
	history: TaskHistory | undefined;
}) {
	if (!history) return null;
	const rows: {
		key: string;
		label: string;
		at: number;
		text: string;
		href?: string | null;
	}[] = [];
	for (const [i, stop] of history.queue.entries())
		rows.push({
			key: `queue-${i}`,
			label: "Queued",
			at: stop.acceptedAt ?? stop.at,
			text:
				stop.queuedAt && stop.acceptedAt
					? `${REASON_WORDS[stop.reason]}, waited ${duration(stop.acceptedAt - stop.queuedAt)} (queued ${clock(stop.queuedAt)}, accepted ${clock(stop.acceptedAt)})`
					: stop.text,
		});
	if (history.childStart)
		rows.push({
			key: "start",
			label: "Child start",
			at: history.childStart.at,
			text:
				history.childStart.text ??
				history.childStart.thread ??
				"Worker started",
		});
	if (history.pr)
		rows.push({
			key: "pr",
			label: "PR",
			at: history.pr.at,
			text: history.pr.text,
			href: history.pr.url,
		});
	if (history.merge)
		rows.push({
			key: "merge",
			label: "Merged",
			at: history.merge.at,
			text: history.merge.text,
		});
	if (history.deploy)
		rows.push({
			key: "deploy",
			label: "Deploy",
			at: history.deploy.at,
			text: history.deploy.text,
		});
	if (history.report)
		rows.push({
			key: "report",
			label: "Report",
			at: history.report.at,
			text: history.report.text,
		});
	if (!rows.length) return null;
	rows.sort((a, b) => a.at - b.at);
	return (
		<section className="obt-section obt-history" aria-label="History">
			<h2 className="obt-label">History</h2>
			<ol className="obt-history-list">
				{rows.map((row) => (
					<li key={row.key} data-history={row.key.replace(/-\d+$/, "")}>
						<span className="obt-history-label">{row.label}</span>
						{row.href ? (
							<a
								className="obt-history-text"
								href={row.href}
								target="_blank"
								rel="noreferrer"
								title={row.text}
							>
								{row.text}
							</a>
						) : (
							<span className="obt-history-text" title={row.text}>
								{row.text}
							</span>
						)}
						<time
							className="obt-history-at"
							dateTime={new Date(row.at).toISOString()}
						>
							{clock(row.at)}
						</time>
					</li>
				))}
			</ol>
		</section>
	);
}
