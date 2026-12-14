import { useMemo, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { TreeNode } from "../shared/model";
import { GLYPH_LABELS } from "../lib/format";
import { paths } from "../lib/route";
import { useRead } from "../hooks/data";
import { useKeys } from "../hooks/keys";
import {
	Empty,
	ErrorNotice,
	Glyph,
	Kbd,
	Loading,
} from "../components/tasks/parts";
import { QueueChip } from "../components/tasks/queue-wait";

/** Depth-first order with each node's depth; orphans (parent not shown) start a tree. */
export function flattenTree(
	nodes: TreeNode[],
): { node: TreeNode; depth: number }[] {
	const ids = new Set(nodes.map((node) => node.thread));
	const children = new Map<string | null, TreeNode[]>();
	for (const node of nodes) {
		const parent = node.parent && ids.has(node.parent) ? node.parent : null;
		children.set(parent, [...(children.get(parent) ?? []), node]);
	}
	const out: { node: TreeNode; depth: number }[] = [];
	const seen = new Set<string>();
	const walk = (parent: string | null, depth: number) => {
		for (const node of children.get(parent) ?? []) {
			if (seen.has(node.thread)) continue;
			seen.add(node.thread);
			out.push({ node, depth });
			walk(node.thread, depth + 1);
		}
	};
	walk(null, 0);
	return out;
}

const ROLE_LABELS: Record<TreeNode["role"], string> = {
	main: "Main",
	orchestrator: "Orchestrator",
	worker: "Worker",
	owner: "Owner",
	summarizer: "Summarizer",
	other: "Thread",
};

export function TreePage() {
	const navigate = useBbNavigate();
	const read = useRead("tree", (rpc) => rpc.call("tree.get", {}), ["tree"]);
	const rows = useMemo(() => flattenTree(read.data?.nodes ?? []), [read.data]);
	const [cursor, setCursor] = useState(0);
	const at = rows.length ? Math.min(cursor, rows.length - 1) : -1;
	const current = at >= 0 ? rows[at]!.node : null;
	useKeys({
		j: () => setCursor(Math.min(at + 1, rows.length - 1)),
		k: () => setCursor(Math.max(at - 1, 0)),
		enter: () => (current ? navigate.toThread(current.thread) : false),
		o: () => (current ? navigate.toThread(current.thread) : false),
		t: () =>
			current?.task
				? navigate.toPluginPanel("tasks", { subPath: paths.task(current.task) })
				: false,
	});
	if (read.error && !read.data)
		return (
			<ErrorNotice
				error={read.error}
				retry={() => void read.refetch()}
				title="Couldn't read the thread tree"
			/>
		);
	if (!read.data) return <Loading text="Reading threads…" />;
	return (
		<div className="obt-page">
			<div className="obt-page-head">
				<h1 className="obt-h1">Threads</h1>
				<span className="obt-muted obt-small">
					Main, the orchestrators and the threads working on tasks.
				</span>
			</div>
			{!rows.length && <Empty title="No threads yet" />}
			<ul className="obt-tree" aria-label="Thread tree">
				{rows.map(({ node, depth }, index) => (
					<li key={node.thread}>
						<button
							type="button"
							className="obt-tree-row"
							aria-current={index === at || undefined}
							style={{ paddingLeft: 12 + depth * 18 }}
							onClick={() => navigate.toThread(node.thread)}
							title={GLYPH_LABELS[node.glyph]}
						>
							<Glyph kind={node.glyph} />
							<span className="obt-truncate">{node.title}</span>
							<span className={`obt-tag obt-role-${node.role}`}>
								{ROLE_LABELS[node.role]}
							</span>
							<span className="obt-grow" />
							<QueueChip thread={node.thread} />
							{node.task && (
								<span className="obt-mono obt-muted">{node.task}</span>
							)}
						</button>
					</li>
				))}
			</ul>
			<footer className="obt-key-footer">
				<span>
					<Kbd k="j" />
					<Kbd k="k" /> Move
				</span>
				<span>
					<Kbd k="enter" /> Open thread
				</span>
				<span>
					<Kbd k="t" /> Open its task
				</span>
			</footer>
		</div>
	);
}
