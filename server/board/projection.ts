// The in-memory projection of the `bb` board: OB's views of every task root in tasks/ and
// inbox/, the registry roots in bb/, every reply in inbox/ threads and the newest reply of
// each work task. Every view gets in through apply(), which keeps the higher `version`
// (OB's rule for merging a snapshot with events) and moves the indexes with it. It holds
// nothing OB doesn't, so a restart loses nothing. Reads here are pure and synchronous.

import {
	type Actor,
	badge,
	band,
	type BareHold,
	type Config,
	type Counts,
	type Glyph,
	type InboxEntry,
	type Item,
	itemStatus,
	type LinkedThread,
	type Need,
	type ObState,
	type Project,
	type ProjectRef,
	type Registry,
	snoozedNow,
	type TaskStatus,
	type TaskSummary,
	taskKey,
	taskStatus,
	type ThreadId,
	type ThreadRole,
	type Ask,
	type Material,
} from "../../shared/model";
import { deriveMaterials, type MachineInfo, type MaterialSource, NO_MACHINES } from "./materials";
import { decodeSecretForm, overwriteAllowed } from "./secret-labels";
import {
	actorOf,
	at,
	CHANNEL,
	createdAtOf,
	decodeAnswer,
	decodeAsk,
	decodeBbOrigin,
	decodeConfig,
	decodeDelivery,
	decodeProject,
	decodeSnooze,
	decodeTaskText,
	dueOf,
	isInboxChannel,
	isTaskChannel,
	LABEL,
	linksOf,
	numberOf,
	oneLine,
	type Principals,
	prose,
	slugOf,
	type WireMessage,
} from "./vocab";

/** What bb knows about its own threads, from BbSide. */
export interface ThreadInfo {
	glyph(thread: ThreadId): Glyph;
	title(thread: ThreadId): string | null;
	parent(thread: ThreadId): ThreadId | null;
	/** When bb created the thread, when bb has it. */
	startedAt?(thread: ThreadId): number | null;
}
export const NO_THREADS: ThreadInfo = { glyph: () => "off", title: () => null, parent: () => null };

export type Scope = "inbox" | "tasks" | "config" | "tree" | "projects" | "board";
/** `by`: the actor id that made the change, when the Board knows it. */
export type Change = { scopes: Scope[]; ids: string[]; by?: string | null };

const OPEN: ReadonlySet<ObState> = new Set(["waiting", "ready", "claimed", "blocked"]);
const FINISHED: ReadonlySet<ObState> = new Set(["completed", "failed", "canceled"]);
const DAY = 24 * 3600_000;

const add = <K, V>(m: Map<K, Set<V>>, k: K, v: V) => {
	let s = m.get(k);
	if (!s) m.set(k, (s = new Set()));
	s.add(v);
};
const drop = <K, V>(m: Map<K, Set<V>>, k: K, v: V) => {
	const s = m.get(k);
	if (!s) return;
	s.delete(v);
	if (!s.size) m.delete(k);
};

/** "you", "Main", "the lin orchestrator": who wrote a reply, for a material's origin. */
export function actorLabel(a: Actor): string {
	switch (a.is) {
		case "user":
			return "you";
		case "main":
			return "Main";
		case "orchestrator":
			return `the ${a.slug} orchestrator`;
		case "bb":
			return "bb";
		default:
			return a.name;
	}
}

export class Projection {
	/** Task roots in tasks/ and inbox/. */
	readonly roots = new Map<string, WireMessage>();
	/** Every reply of each inbox/ thread, oldest first. */
	readonly replies = new Map<string, WireMessage[]>();
	/** The newest reply of each tasks/ thread. */
	readonly last = new Map<string, WireMessage>();
	/** Bumped on every reply event in a tasks/ thread, older replies too: when to read it again. */
	readonly threadRev = new Map<string, number>();
	/** Last activity per root, ms. */
	readonly touched = new Map<string, number>();
	/** When a root reached its end state, ms (completed, failed, canceled). */
	readonly endedAt = new Map<string, number>();
	readonly registry = new Map<string, WireMessage>();
	config: WireMessage | null = null;
	ordersRoot: WireMessage | null = null;
	orders: WireMessage | null = null;

	readonly byChannel = new Map<string, Set<string>>();
	readonly byThread = new Map<ThreadId, Set<string>>();
	readonly neededBy = new Map<string, Set<string>>();
	readonly itemsByTask = new Map<string, Set<string>>();
	readonly byKey = new Map<string, string>();
	readonly projectBySlug = new Map<string, Project>();
	readonly projectById = new Map<string, Project>();

	constructor(
		readonly principals: Principals,
		public threads: ThreadInfo = NO_THREADS,
		readonly userName = "you",
		public machines: MachineInfo = NO_MACHINES,
	) {}

	// ---- in --------------------------------------------------------------------------------

	/** The one way a view gets in. Returns what changed, or null when nothing did. */
	apply(m: WireMessage, eventAt?: number): Change | null {
		const when = eventAt ?? Math.max(at(m.editedAt ?? m.createdAt), at(m.createdAt));
		if (m.re === null || m.re === undefined || m.re === m.id) return this.applyRoot(m, when);
		return this.applyReply(m, when);
	}

	private applyRoot(m: WireMessage, when: number): Change | null {
		const ch = m.channel;
		if (ch === CHANNEL.projects) {
			const prev = this.registry.get(m.id);
			if (prev && prev.version >= m.version) return null;
			if (prev) this.unindexProject(prev);
			if (m.deleted) this.registry.delete(m.id);
			else {
				this.registry.set(m.id, m);
				this.indexProject(m);
			}
			return { scopes: ["projects", "config", "tree", "tasks", "inbox"], ids: [m.id] };
		}
		if (ch === CHANNEL.config) {
			if (this.config && this.config.id !== m.id && Number(this.config.id) < Number(m.id)) return null;
			if (this.config && this.config.id === m.id && this.config.version >= m.version) return null;
			this.config = m.deleted ? null : m;
			return { scopes: ["config", "tree"], ids: [m.id] };
		}
		if (ch === CHANNEL.orders) {
			if (this.ordersRoot && Number(this.ordersRoot.id) < Number(m.id)) return null;
			if (this.ordersRoot?.id === m.id && this.ordersRoot.version >= m.version) return null;
			this.ordersRoot = m.deleted ? null : m;
			return { scopes: ["config"], ids: [m.id] };
		}
		if (!isTaskChannel(ch) && !isInboxChannel(ch)) return { scopes: ["board"], ids: [m.id] };
		const prev = this.roots.get(m.id);
		if (prev && prev.version >= m.version) return null;
		if (prev) this.unindex(prev);
		if (m.deleted || !m.task) {
			this.roots.delete(m.id);
			if (!prev) return { scopes: ["board"], ids: [m.id] };
		} else {
			this.roots.set(m.id, m);
			this.index(m);
			if (FINISHED.has(m.task.state)) {
				if (!prev || prev.task?.state !== m.task.state || !this.endedAt.has(m.id)) this.endedAt.set(m.id, when);
			} else this.endedAt.delete(m.id);
		}
		this.touch(m.id, when);
		return { scopes: ["inbox", "tasks", "tree", "board"], ids: [m.id] };
	}

	private applyReply(m: WireMessage, when: number): Change | null {
		const root = m.re!;
		if (m.channel === CHANNEL.orders) {
			if (m.deleted) {
				if (this.orders?.id === m.id) this.orders = null;
				return { scopes: ["config"], ids: [root] };
			}
			if (this.orders && Number(this.orders.id) > Number(m.id)) return null;
			if (this.orders?.id === m.id && this.orders.version >= m.version) return null;
			this.orders = m;
			return { scopes: ["config"], ids: [root] };
		}
		if (isInboxChannel(m.channel)) {
			const list = this.replies.get(root) ?? [];
			const i = list.findIndex((r) => r.id === m.id);
			if (i >= 0) {
				if (list[i]!.version >= m.version) return null;
				if (m.deleted) list.splice(i, 1);
				else list[i] = m;
			} else if (!m.deleted) {
				list.push(m);
				list.sort((a, b) => Number(a.id) - Number(b.id));
			}
			this.replies.set(root, list);
			this.touch(root, when);
			return { scopes: ["inbox", "tasks"], ids: [root, m.id] };
		}
		if (isTaskChannel(m.channel)) {
			const prev = this.last.get(root);
			if (prev && prev.id === m.id && prev.version >= m.version) return null;
			this.threadRev.set(root, (this.threadRev.get(root) ?? 0) + 1);
			if (prev && Number(prev.id) > Number(m.id)) return { scopes: ["tasks"], ids: [root, m.id] };
			if (m.deleted) this.last.delete(root);
			else this.last.set(root, m);
			this.touch(root, when);
			return { scopes: ["tasks"], ids: [root, m.id] };
		}
		return { scopes: ["board"], ids: [root, m.id] };
	}

	private touch(id: string, when: number) {
		if ((this.touched.get(id) ?? 0) < when) this.touched.set(id, when);
	}

	private index(m: WireMessage) {
		add(this.byChannel, m.channel, m.id);
		const slug = slugOf(m.channel);
		if (isTaskChannel(m.channel)) {
			for (const link of linksOf(m.labels)) add(this.byThread, link.thread, m.id);
			const n = numberOf(m);
			if (slug && n !== null) this.byKey.set(`${slug}#${n}`, m.id);
			if (m.task && OPEN.has(m.task.state)) for (const need of m.task.needs) add(this.neededBy, need, m.id);
		} else {
			const task = m.labels[LABEL.task];
			if (task) add(this.itemsByTask, task, m.id);
			for (const key of [LABEL.source, LABEL.wake, LABEL.nativeThread, LABEL.failureThread]) {
				const t = m.labels[key];
				if (t) add(this.byThread, t, m.id);
			}
		}
	}

	private unindex(m: WireMessage) {
		drop(this.byChannel, m.channel, m.id);
		const slug = slugOf(m.channel);
		if (isTaskChannel(m.channel)) {
			for (const link of linksOf(m.labels)) drop(this.byThread, link.thread, m.id);
			const n = numberOf(m);
			if (slug && n !== null && this.byKey.get(`${slug}#${n}`) === m.id) this.byKey.delete(`${slug}#${n}`);
			for (const need of m.task?.needs ?? []) drop(this.neededBy, need, m.id);
		} else {
			const task = m.labels[LABEL.task];
			if (task) drop(this.itemsByTask, task, m.id);
			for (const key of [LABEL.source, LABEL.wake, LABEL.nativeThread, LABEL.failureThread]) {
				const t = m.labels[key];
				if (t) drop(this.byThread, t, m.id);
			}
		}
	}

	private indexProject(m: WireMessage) {
		const p = decodeProject(m);
		if (!p) return;
		// Two roots for one bb project: the older one wins, so the registry never flips.
		const prev = this.projectById.get(p.projectId);
		if (prev && Number(prev.registryId) < Number(m.id)) return;
		this.projectById.set(p.projectId, p);
		this.projectBySlug.set(p.slug, p);
	}
	private unindexProject(m: WireMessage) {
		const p = decodeProject(m);
		if (!p) return;
		if (this.projectById.get(p.projectId)?.registryId === m.id) this.projectById.delete(p.projectId);
		if (this.projectBySlug.get(p.slug)?.registryId === m.id) this.projectBySlug.delete(p.slug);
	}

	// ---- registry ----------------------------------------------------------------------------

	configView(): Config {
		return decodeConfig(this.config, this.orders, this.principals);
	}
	registryView(): Registry {
		return { config: this.configView(), projects: this.projects() };
	}
	projects(): Project[] {
		return [...this.projectById.values()].sort((a, b) => a.name.localeCompare(b.name));
	}
	ref(p: Project): ProjectRef {
		return { projectId: p.projectId, slug: p.slug, name: p.name, prefix: p.prefix, color: p.color };
	}
	projectOfChannel(channel: string): Project | null {
		const slug = slugOf(channel);
		return slug ? (this.projectBySlug.get(slug) ?? null) : null;
	}

	/** The thread's role, from the registry and the links. */
	roleOf(thread: ThreadId): ThreadRole {
		const config = this.configView();
		if (config.main === thread) return "main";
		for (const p of this.projectById.values()) {
			if (p.orchestrator === thread) return "orchestrator";
			if (p.summarizer === thread) return "summarizer";
		}
		let owner = false;
		for (const id of this.byThread.get(thread) ?? []) {
			const root = this.roots.get(id);
			if (!root || !isTaskChannel(root.channel)) continue;
			const as = root.labels[LABEL.link(thread)];
			if (as === "worker") return "worker";
			if (as === "owner") owner = true;
		}
		return owner ? "owner" : "other";
	}

	// ---- routing -----------------------------------------------------------------------------

	/**
	 * Who acts on a root: its owner resolved to a bb thread. A `wake` label wins. Main's items
	 * go to Main; an orchestrator's to its project's registered thread, else Main; the plugin's
	 * own items to the owner of the work task they name.
	 */
	routeOf(rootId: string, depth = 0): { thread: ThreadId | null; why: string } {
		const root = this.roots.get(rootId);
		if (!root?.task) return { thread: null, why: `#${rootId} is not on the board` };
		const wake = root.labels[LABEL.wake];
		if (wake) return { thread: wake, why: "the wake label" };
		const config = this.configView();
		const owner = actorOf(root.task.by, this.principals);
		const project = this.projectOfChannel(root.channel);
		const orchOrMain = (p: Project | null) =>
			p?.orchestrator
				? { thread: p.orchestrator, why: `${p.name}'s orchestrator` }
				: config.main
					? { thread: config.main, why: p ? `Main, as ${p.name} has no orchestrator` : "Main" }
					: { thread: null, why: "no Main is set" };
		switch (owner.is) {
			case "main":
				return config.main ? { thread: config.main, why: "Main" } : { thread: null, why: "no Main is set" };
			case "orchestrator":
				return orchOrMain(this.projectBySlug.get(owner.slug) ?? project);
			case "bb": {
				const task = root.labels[LABEL.task];
				if (task && depth < 2 && this.roots.has(task)) return this.routeOf(task, depth + 1);
				return { thread: null, why: "bb's own item names no work task" };
			}
			default:
				return root.channel === CHANNEL.inbox("main") ? orchOrMain(null) : orchOrMain(project);
		}
	}

	// ---- items -------------------------------------------------------------------------------

	isItem(id: string): boolean {
		const r = this.roots.get(id);
		return !!r && isInboxChannel(r.channel);
	}
	isWorkTask(id: string): boolean {
		const r = this.roots.get(id);
		return !!r && isTaskChannel(r.channel);
	}

	/** The newest reply by the user on a root (inbox/ threads only). */
	userReply(rootId: string): WireMessage | null {
		const list = this.replies.get(rootId) ?? [];
		for (let i = list.length - 1; i >= 0; i--) if (list[i]!.by.principal === this.principals.user) return list[i]!;
		return null;
	}

	private secretForm(labels: Record<string, string>) {
		const form = decodeSecretForm(labels);
		return form ? { ...form, threadTitle: this.threads.title(form.thread) } : null;
	}

	item(id: string, now: number): Item | null {
		const root = this.roots.get(id);
		if (!root?.task || !isInboxChannel(root.channel)) return null;
		const t = root.task;
		const ask = decodeAsk(root, t.blocked?.kind) ?? {
			kind: "question" as const,
			ask: oneLine(t.blocked?.reason ?? (prose(root.text) || `#${root.id}`), 120),
			why: "",
			options: [],
			pick: null,
			steps: [],
			needsOutput: false,
			agentCanRun: false,
			evidence: [],
			secret: null,
			details: prose(root.text) || null,
			legacy: false,
		};
		const owner = actorOf(t.by, this.principals);
		const reply = this.userReply(id);
		const answer = reply ? decodeAnswer(reply, actorOf(reply.by, this.principals, this.userName)) : null;
		const delivery = reply ? decodeDelivery(reply.labels) : null;
		const createdAt = createdAtOf(root);
		const updatedAt = this.touched.get(id) ?? createdAt;
		const status = itemStatus(
			t.state,
			answer,
			delivery,
			{ result: t.result, reason: t.reason, at: this.endedAt.get(id) ?? updatedAt },
			t.claim ? at(t.claim.until) : null,
		);
		const taskId = root.labels[LABEL.task] ?? null;
		const task = taskId ? this.roots.get(taskId) : undefined;
		const taskProject = task ? this.projectOfChannel(task.channel) : null;
		const project = this.projectOfChannel(root.channel) ?? taskProject;
		const dueAt = dueOf(root.labels);
		const stopsWork =
			ask.kind === "failed" ||
			[...(this.neededBy.get(id) ?? [])].some((tid) => {
				const s = this.roots.get(tid)?.task?.state;
				return !!s && OPEN.has(s);
			});
		const snooze = decodeSnooze(root.labels[LABEL.snooze]);
		return {
			id,
			number: numberOf(root),
			project: project ? this.ref(project) : null,
			task:
				task && taskProject
					? { id: task.id, key: this.keyOf(task, taskProject), title: decodeTaskText(task.text).title }
					: task
						? { id: task.id, key: `#${task.id}`, title: decodeTaskText(task.text).title }
						: null,
			ask,
			bb: owner.is === "bb" ? decodeBbOrigin(root.labels) : null,
			secretForm: ask.kind === "secret" ? this.secretForm(root.labels) : null,
			secretOverwrite: ask.kind === "secret" && overwriteAllowed(root.labels),
			owner,
			source: root.labels[LABEL.source] ?? null,
			target: this.routeOf(id).thread,
			dueAt,
			status,
			stopsWork,
			band: band(dueAt, stopsWork, now),
			snooze,
			snoozedNow: snoozedNow(snooze, root.revision, dueAt, now),
			revision: root.revision,
			createdAt,
			updatedAt,
			materials: this.itemMaterials(root, ask),
		};
	}

	/** The item's root (its ask, steps, details, evidence) and every reply, with their files. */
	itemMaterials(root: WireMessage, ask: Ask): Material[] {
		const stepTexts = ask.steps.flatMap((s) => [
			s.do,
			s.where,
			s.check,
			s.command ?? "",
			...s.values.map((v) => v.value),
		]);
		const sources: MaterialSource[] = [
			{
				messageId: root.id,
				from: "Item",
				texts: [ask.ask, ask.why, ...stepTexts, ask.details ?? ""],
				evidence: ask.evidence,
				labels: root.labels,
				attachments: root.attachments ?? [],
			},
			...(this.replies.get(root.id) ?? []).filter((r) => !r.deleted).map((r) => this.replySource(r)),
		];
		const origin = actorOf(root.task?.by ?? root.by, this.principals).is === "bb" ? root.labels : {};
		return deriveMaterials(sources, {
			rootId: root.id,
			machines: this.machines,
			rootLabels: root.labels,
			threads: [
				root.labels[LABEL.source],
				root.labels[LABEL.wake],
				origin[LABEL.nativeThread],
				origin[LABEL.failureThread],
				this.routeOf(root.id).thread,
			],
		});
	}

	/** A work task's root and the replies given (the projection keeps only the newest). */
	taskMaterials(root: WireMessage, replies: WireMessage[]): Material[] {
		const owners = linksOf(root.labels).sort((a, b) => (a.as === b.as ? 0 : a.as === "owner" ? -1 : 1));
		return deriveMaterials(
			[
				{
					messageId: root.id,
					from: "Description",
					texts: [prose(root.text)],
					evidence: [],
					labels: root.labels,
					attachments: root.attachments ?? [],
				},
				...replies.filter((r) => !r.deleted).map((r) => this.replySource(r)),
			],
			{
				rootId: root.id,
				machines: this.machines,
				rootLabels: root.labels,
				threads: [...owners.map((l) => l.thread), this.routeOf(root.id).thread],
			},
		);
	}

	private replySource(r: WireMessage): MaterialSource {
		const outcome = r.labels[LABEL.outcome];
		return {
			messageId: r.id,
			from: outcome ? `Outcome: ${outcome}` : `Reply by ${actorLabel(actorOf(r.by, this.principals, this.userName))}`,
			texts: [prose(r.text)],
			evidence: [],
			labels: r.labels,
			attachments: r.attachments ?? [],
		};
	}

	itemsOfTask(taskId: string, now: number): Item[] {
		return [...(this.itemsByTask.get(taskId) ?? [])].flatMap((id) => this.item(id, now) ?? []);
	}

	// ---- work tasks --------------------------------------------------------------------------

	keyOf(root: WireMessage, project: Project | null = this.projectOfChannel(root.channel)): string {
		const n = numberOf(root);
		if (!project || n === null) return `#${root.id}`;
		return taskKey(project.prefix, n);
	}

	taskByKey(key: string): string | null {
		const m = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(key);
		if (!m) return null;
		for (const p of this.projectById.values())
			if (p.prefix === m[1]) {
				const id = this.byKey.get(`${p.slug}#${Number(m[2])}`);
				if (id) return id;
			}
		return null;
	}

	linked(root: WireMessage): LinkedThread[] {
		return linksOf(root.labels).map((l) => ({
			thread: l.thread,
			as: l.as,
			title: this.threads.title(l.thread) ?? l.thread,
			glyph: this.threads.glyph(l.thread),
		}));
	}

	needOf(id: string, now: number): Need | null {
		const root = this.roots.get(id);
		if (!root?.task) return null;
		if (isInboxChannel(root.channel)) {
			const item = this.item(id, now);
			return item ? { is: "item", id, ask: item.ask.ask, status: item.status.is } : null;
		}
		return { is: "task", id, key: this.keyOf(root), title: decodeTaskText(root.text).title, state: root.task.state };
	}

	task(id: string, now: number): TaskSummary | null {
		const root = this.roots.get(id);
		if (!root?.task || !isTaskChannel(root.channel)) return null;
		const project = this.projectOfChannel(root.channel);
		const ref: ProjectRef = project
			? this.ref(project)
			: {
					projectId: "",
					slug: slugOf(root.channel) ?? "",
					name: slugOf(root.channel) ?? root.channel,
					prefix: "#",
					color: "#6b7280",
				};
		const t = root.task;
		const needs = t.needs.flatMap((n) => this.needOf(n, now) ?? []);
		const threads = this.linked(root);
		const hold = t.blocked ? { kind: t.blocked.kind ?? "blocked", reason: t.blocked.reason } : null;
		const status: TaskStatus = taskStatus(t.state, hold, needs, threads, { result: t.result, reason: t.reason });
		const last = this.last.get(id) ?? null;
		const createdAt = createdAtOf(root);
		const openItems = [...(this.itemsByTask.get(id) ?? [])].filter((i) => {
			const s = this.roots.get(i)?.task?.state;
			return !!s && !FINISHED.has(s);
		}).length;
		return {
			id,
			key: this.keyOf(root, project),
			number: numberOf(root) ?? 0,
			project: ref,
			title: decodeTaskText(root.text).title,
			state: t.state,
			status,
			owner: actorOf(t.by, this.principals),
			threads,
			needs,
			openItems,
			last: last
				? {
						text: oneLine(prose(last.text), 240),
						by: actorOf(last.by, this.principals, this.userName),
						at: createdAtOf(last),
						outcome: last.labels[LABEL.outcome] ?? null,
					}
				: null,
			activityAt: this.touched.get(id) ?? createdAt,
			createdAt,
			doneAt: FINISHED.has(t.state) ? (this.endedAt.get(id) ?? this.touched.get(id) ?? createdAt) : null,
		};
	}

	tasks(
		q: { projectId?: string; filter?: "all" | "open" | "waiting" | "done"; query?: string },
		now: number,
	): TaskSummary[] {
		const project = q.projectId ? this.projectById.get(q.projectId) : null;
		if (q.projectId && !project) return [];
		const ids = project
			? (this.byChannel.get(CHANNEL.tasks(project.slug)) ?? new Set<string>())
			: [...this.roots.keys()].filter((id) => isTaskChannel(this.roots.get(id)!.channel));
		const needle = q.query?.trim().toLowerCase();
		const out: TaskSummary[] = [];
		for (const id of ids) {
			const root = this.roots.get(id)!;
			if (root.labels[LABEL.migGap]) continue;
			const state = root.task!.state;
			const f = q.filter ?? "all";
			if (f === "open" && !OPEN.has(state)) continue;
			if (f === "done" && !FINISHED.has(state)) continue;
			const s = this.task(id, now);
			if (!s) continue;
			if (f === "waiting" && s.status.is !== "waiting_on_you" && s.status.is !== "held") continue;
			if (needle && !s.key.toLowerCase().includes(needle) && !s.title.toLowerCase().includes(needle)) continue;
			out.push(s);
		}
		return out.sort((a, b) => b.activityAt - a.activityAt || b.number - a.number);
	}

	// ---- inbox -------------------------------------------------------------------------------

	private matches(root: WireMessage, q: { projectId?: string; taskId?: string }): boolean {
		if (q.projectId) {
			const p = this.projectOfChannel(root.channel);
			const tid = root.labels[LABEL.task];
			const tp = tid ? this.projectOfChannel(this.roots.get(tid)?.channel ?? "") : null;
			if (p?.projectId !== q.projectId && tp?.projectId !== q.projectId) return false;
		}
		if (q.taskId && root.id !== q.taskId && root.labels[LABEL.task] !== q.taskId) return false;
		return true;
	}

	hold(id: string, now: number): BareHold | null {
		const root = this.roots.get(id);
		if (!root?.task?.blocked || root.task.state !== "blocked" || !isTaskChannel(root.channel)) return null;
		const task = this.task(id, now);
		if (!task) return null;
		return {
			task,
			hold: { kind: root.task.blocked.kind ?? "blocked", reason: root.task.blocked.reason },
			createdAt: this.touched.get(id) ?? task.createdAt,
		};
	}

	inbox(q: { view: "waiting" | "answered"; projectId?: string; taskId?: string }, now: number): InboxEntry[] {
		const items: Item[] = [];
		const holds: BareHold[] = [];
		for (const root of this.roots.values()) {
			if (!this.matches(root, q)) continue;
			const state = root.task!.state;
			if (isInboxChannel(root.channel)) {
				if (q.view === "waiting" ? state !== "blocked" : state === "blocked") continue;
				const item = this.item(root.id, now);
				if (!item) continue;
				if (
					q.view === "answered" &&
					(item.status.is === "resolved" || item.status.is === "dismissed") &&
					now - item.status.at > DAY
				)
					continue;
				items.push(item);
			} else if (q.view === "waiting" && state === "blocked") {
				const h = this.hold(root.id, now);
				if (h) holds.push(h);
			}
		}
		if (q.view === "answered") {
			return items.sort((a, b) => b.updatedAt - a.updatedAt).map((item) => ({ is: "item", item }));
		}
		const rank = { due: 0, stopped: 1, goes_on: 2 } as const;
		const entries: { e: InboxEntry; snoozed: boolean; band: number; due: number; created: number }[] = [
			...items.map((item) => ({
				e: { is: "item" as const, item },
				snoozed: item.snoozedNow,
				band: rank[item.band],
				due: item.dueAt ?? Number.MAX_SAFE_INTEGER,
				created: item.createdAt,
			})),
			...holds.map((hold) => {
				const root = this.roots.get(hold.task.id)!;
				const snooze = decodeSnooze(root.labels[LABEL.snooze]);
				return {
					e: { is: "hold" as const, hold },
					snoozed: snoozedNow(snooze, root.revision, null, now),
					band: rank.stopped,
					due: Number.MAX_SAFE_INTEGER,
					created: hold.createdAt,
				};
			}),
		];
		entries.sort(
			(a, b) => Number(a.snoozed) - Number(b.snoozed) || a.band - b.band || a.due - b.due || a.created - b.created,
		);
		return entries.map((x) => x.e);
	}

	counts(now: number): Counts {
		const waitingItems: Item[] = [];
		let holds = 0;
		let snoozedHolds = 0;
		let open = 0;
		let working = 0;
		for (const root of this.roots.values()) {
			const state = root.task!.state;
			if (isInboxChannel(root.channel)) {
				if (state === "blocked") {
					const item = this.item(root.id, now);
					if (item) waitingItems.push(item);
				}
				continue;
			}
			if (OPEN.has(state)) open++;
			if (state === "blocked") {
				const snooze = decodeSnooze(root.labels[LABEL.snooze]);
				if (snoozedNow(snooze, root.revision, null, now)) snoozedHolds++;
				else holds++;
			}
			if (
				(state === "ready" || state === "claimed") &&
				linksOf(root.labels).some((l) => this.threads.glyph(l.thread) === "working")
			)
				working++;
		}
		const b = badge(waitingItems, now);
		const snoozed = waitingItems.filter((i) => i.snoozedNow).length + snoozedHolds;
		return { waiting: b.count + holds, snoozed, open, working, badge: b.tone };
	}

	/** Item ids a thread raised, should act on, or that belong to its tasks. */
	itemsForThread(thread: ThreadId, role: ThreadRole, now: number): Item[] {
		const ids = new Set<string>();
		for (const id of this.byThread.get(thread) ?? []) {
			const root = this.roots.get(id);
			if (!root) continue;
			if (isInboxChannel(root.channel)) ids.add(id);
			else for (const i of this.itemsByTask.get(id) ?? []) ids.add(i);
		}
		if (role === "orchestrator") {
			for (const p of this.projectById.values())
				if (p.orchestrator === thread) for (const i of this.byChannel.get(CHANNEL.inbox(p.slug)) ?? []) ids.add(i);
		}
		if (role === "main") for (const i of this.byChannel.get(CHANNEL.inbox("main")) ?? []) ids.add(i);
		return [...ids]
			.flatMap((id) => this.item(id, now) ?? [])
			.sort(
				(a, b) => Number(b.status.is === "waiting") - Number(a.status.is === "waiting") || b.updatedAt - a.updatedAt,
			);
	}

	tasksForThread(thread: ThreadId, role: ThreadRole, now: number): TaskSummary[] {
		const ids = new Set<string>();
		for (const id of this.byThread.get(thread) ?? []) if (this.isWorkTask(id)) ids.add(id);
		if (role === "orchestrator")
			for (const p of this.projectById.values())
				if (p.orchestrator === thread)
					for (const id of this.byChannel.get(CHANNEL.tasks(p.slug)) ?? []) {
						const s = this.roots.get(id)?.task?.state;
						if (s && OPEN.has(s)) ids.add(id);
					}
		return [...ids].flatMap((id) => this.task(id, now) ?? []).sort((a, b) => b.activityAt - a.activityAt);
	}
}
