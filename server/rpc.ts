// Thin handlers for shared/contract.ts. Reads answer from the projection; writes go to OB
// through Board and return the view once OB accepted them.

import { type BbPluginApi, experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { rpcContract, type Overview } from "../shared/contract";
import type { Config, ModelChoice, RowBadge, ThreadId, TreeNode } from "../shared/model";
import { UserError } from "./board/board";
import { SecretFileError } from "./secret-file";
import type { Runtime } from "./runtime";

const EMPTY_CONFIG: Config = { main: null, mainModel: null, summaryModel: null, setupDone: false, orders: null };
const ZERO = { waiting: 0, snoozed: 0, open: 0, working: 0, badge: "neutral" as const };

/** UserError reads as itself; anything else keeps OB's message, never a token. */
function user<T>(fn: () => Promise<T>): Promise<T> {
	return fn().catch((error: unknown) => {
		if (error instanceof UserError) throw new Error(error.message);
		throw error;
	});
}

/**
 * The secret input's RPCs. Their expected failures are refusals, which bb hands to the caller
 * without logging them. Their messages are fixed sentences with names and paths; anything else
 * becomes one generic line, so no message from deeper down can carry a value out.
 */
function secretCall<T>(fn: () => Promise<T>, log: (line: string) => void): Promise<T> {
	return fn().catch((error: unknown) => {
		if (error instanceof UserError || error instanceof SecretFileError)
			throw new experimental_PluginRpcRefusal({
				code: error instanceof SecretFileError && error.code === "conflict" ? "conflict" : "invalid",
				message: error.message,
			});
		const e = (error ?? {}) as { name?: unknown; status?: unknown; code?: unknown };
		log(
			`bb Tasks: a secret input call failed (${[e.name, e.status, e.code].filter((x) => typeof x === "string" || typeof x === "number").join(" ") || "unknown"})`,
		);
		throw new Error("bb Tasks couldn't finish that. Nothing was written. Try again.");
	});
}

export function registerRpc(bb: BbPluginApi, rt: Runtime) {
	const now = () => Date.now();
	const p = () => rt.board.p;
	const secret = <T>(fn: () => Promise<T>) => secretCall(fn, (line) => bb.log.warn(line));

	async function hostProjects() {
		return (await bb.sdk.projects.list({ includePersonal: true } as never)) as unknown as {
			id: string;
			name: string;
			kind?: string;
		}[];
	}

	async function spawnMain(projectId: string, model: ModelChoice) {
		const thread = (await bb.sdk.threads.spawn({
			projectId,
			environment: { type: "project-default" },
			providerId: model.providerId,
			model: model.model,
			reasoningLevel: model.reasoningLevel ?? undefined,
			title: "Main",
			visibility: "visible",
			prompt: "You are Main for bb Tasks. Introduce yourself in two lines and wait for the user's work.",
		} as never)) as unknown as { id: ThreadId };
		return thread.id;
	}

	bb.rpc.register(rpcContract, {
		overview: async () => {
			const board = rt.maybeBoard;
			if (!board) {
				const o: Overview = {
					registry: { config: EMPTY_CONFIG, projects: [] },
					counts: ZERO,
					projects: [],
					live: rt.live(),
					boardUrl: null,
				};
				return o;
			}
			const t = now();
			const projects = board.p.projects().map((x) => ({
				...x,
				open: board.p.tasks({ projectId: x.projectId, filter: "open" }, t).length,
				waiting: board.p
					.inbox({ view: "waiting", projectId: x.projectId }, t)
					.filter((e) => (e.is === "item" ? !e.item.snoozedNow : true)).length,
			}));
			return {
				registry: board.p.registryView(),
				counts: board.p.counts(t),
				projects,
				live: board.live,
				boardUrl: rt.boardUrl(),
			};
		},

		"inbox.list": async (q) => {
			const board = rt.maybeBoard;
			if (!board) return { entries: [], counts: ZERO };
			const t = now();
			return { entries: board.p.inbox(q, t), counts: board.p.counts(t) };
		},
		"inbox.answer": (input) =>
			user(async () => {
				const board = rt.board;
				const item = board.p.item(input.id, now());
				if (item?.bb) await rt.bbside.answerBbItem(input);
				else await board.answer(input);
				return { entry: board.entry(input.id) };
			}),
		"inbox.answerMany": async ({ answers }) => {
			const board = rt.board;
			const entries = [];
			const failed: { id: string; error: string }[] = [];
			for (const a of answers) {
				try {
					const item = board.p.item(a.id, now());
					if (item?.bb) await rt.bbside.answerBbItem(a);
					else await board.answer(a);
					entries.push(board.entry(a.id));
				} catch (error) {
					failed.push({ id: a.id, error: error instanceof Error ? error.message : String(error) });
				}
			}
			return { entries, failed };
		},
		"inbox.dismiss": ({ id, reason, clientId }) =>
			user(async () => ({ entry: await rt.board.dismiss(id, reason ?? null, clientId) })),
		"inbox.snooze": ({ id, until }) => user(async () => ({ entry: await rt.board.snooze(id, until) })),
		"inbox.unsnooze": ({ id }) => user(async () => ({ entry: await rt.board.unsnooze(id) })),
		"inbox.requestSecret": ({ id }) => user(() => rt.bbside.requestSecret(id)),
		"inbox.openSecretInput": ({ id }) => secret(() => rt.bbside.openSecretInput(id)),
		"inbox.saveSecretInput": ({ id, nonce, values }) => secret(() => rt.bbside.forms.saveInput(id, nonce, values)),
		"inbox.cancelSecretInput": ({ id, nonce }) => secret(() => rt.bbside.forms.cancelInput(id, nonce)),
		"inbox.redeliver": ({ replyId }) =>
			user(async () => {
				const n = rt.notifier;
				if (!n || !rt.settings.notifier) throw new UserError("Turn the notifier on in Setup first.");
				return { delivery: await n.redeliver(replyId) };
			}),

		"tasks.list": async (q) => {
			const board = rt.maybeBoard;
			if (!board) return { tasks: [], total: 0 };
			const tasks = board.p.tasks(q, now());
			return { tasks, total: tasks.length };
		},
		"tasks.get": (q) =>
			user(async () => {
				const id = "id" in q ? q.id : p().taskByKey(q.key);
				if (!id) throw new UserError(`No task ${"key" in q ? q.key : ""} on the board.`);
				return rt.board.detail(id);
			}),
		"materials.list": ({ id }) => user(async () => ({ materials: await rt.board.materials(id) })),
		"tasks.forThread": async ({ threadId }) => {
			const board = rt.maybeBoard;
			if (!board) return { role: "other" as const, tasks: [], items: [] };
			const role = board.p.roleOf(threadId);
			const t = now();
			return {
				role,
				tasks: board.p.tasksForThread(threadId, role, t),
				items: board.p.itemsForThread(threadId, role, t),
			};
		},
		"tasks.message": ({ id, text, clientId }) =>
			user(async () => {
				await rt.board.message(id, text, clientId);
				return { task: rt.board.task(id) };
			}),
		"tasks.cancel": ({ id, reason, clientId }) =>
			user(async () => ({ task: await rt.board.cancelTask(id, reason ?? null, clientId) })),
		"tasks.refreshSummary": ({ id }) =>
			user(async () => {
				rt.board.task(id);
				return { queued: (await rt.summarizer?.now(id)) ?? false };
			}),
		"tasks.rowBadges": async ({ threadIds }) => {
			const out: Record<string, RowBadge> = {};
			const board = rt.maybeBoard;
			if (!board) return out;
			const t = now();
			for (const thread of threadIds) {
				const role = board.p.roleOf(thread);
				const glyph = rt.threads.glyph(thread);
				const waiting = board.p
					.itemsForThread(thread, role, t)
					.filter((i) => i.status.is === "waiting" && !i.snoozedNow).length;
				if (role === "worker" || role === "owner") {
					const task = board.p.tasksForThread(thread, role, t)[0];
					out[thread] = task ? { key: task.key, color: task.project.color, waiting, glyph } : null;
				} else if (role === "orchestrator") {
					const project = board.p.projects().find((x) => x.orchestrator === thread);
					out[thread] = project ? { key: project.prefix, color: project.color, waiting, glyph } : null;
				} else if (role === "main") out[thread] = { key: "Main", color: "#6b7280", waiting, glyph };
				else out[thread] = null;
			}
			return out;
		},

		"queue.list": async () => ({ waits: rt.queueWaits(), at: now() }),
		"tree.get": async ({ projectId }) => {
			const board = rt.maybeBoard;
			if (!board) return { nodes: [] };
			const nodes: TreeNode[] = [];
			const seen = new Set<ThreadId>();
			const add = (n: TreeNode) => {
				if (seen.has(n.thread)) return;
				seen.add(n.thread);
				nodes.push(n);
			};
			const title = (t: ThreadId, fallback: string) => rt.threads.title(t) ?? fallback;
			const main = board.p.configView().main;
			if (main && !projectId)
				add({
					thread: main,
					parent: null,
					role: "main",
					title: title(main, "Main"),
					glyph: rt.threads.glyph(main),
					task: null,
				});
			const t = now();
			for (const x of board.p.projects()) {
				if (projectId && x.projectId !== projectId) continue;
				if (x.orchestrator)
					add({
						thread: x.orchestrator,
						parent: !projectId && main ? main : null,
						role: "orchestrator",
						title: title(x.orchestrator, `${x.name} orchestrator`),
						glyph: rt.threads.glyph(x.orchestrator),
						task: null,
					});
				for (const task of board.p.tasks({ projectId: x.projectId, filter: "open" }, t))
					for (const l of task.threads)
						add({
							thread: l.thread,
							parent: rt.threads.parent(l.thread) ?? x.orchestrator ?? null,
							role: l.as,
							title: l.title,
							glyph: l.glyph,
							task: task.key,
						});
			}
			return { nodes };
		},

		"board.channels": () => user(async () => ({ channels: await rt.board.channels() })),
		"board.threads": ({ channel, before }) => user(() => rt.board.threads(channel, before)),
		"board.thread": ({ id }) => user(() => rt.board.boardThread(id)),
		"board.reply": ({ re, text, clientId }) => user(async () => ({ row: await rt.board.reply(re, text, clientId) })),
		"board.react": ({ id, emoji, on }) => user(async () => ({ row: await rt.board.react(id, emoji, on) })),
		"board.label": ({ id, set, unset }) => user(async () => ({ row: await rt.board.setLabels(id, set, unset) })),

		"config.update": (patch) =>
			user(() =>
				rt.board.setConfig({
					...(patch.summaryModel !== undefined ? { summaryModel: patch.summaryModel } : {}),
					...(patch.setupDone !== undefined ? { setupDone: patch.setupDone } : {}),
				}),
			),
		"main.assign": ({ threadId }) => user(() => rt.board.setConfig({ main: threadId })),
		"main.create": ({ projectId, model }) =>
			user(async () => {
				const choice = model ?? rt.board.p.configView().mainModel;
				if (!choice) throw new UserError("Pick a model for Main first.");
				const thread = await spawnMain(projectId, choice);
				return rt.board.setConfig({ main: thread, mainModel: choice });
			}),
		"main.setModel": ({ model }) =>
			user(async () => {
				const main = rt.board.p.configView().main;
				if (main && model) {
					const t = (await bb.sdk.threads.get({ threadId: main })) as unknown as { providerId?: string | null };
					if (t.providerId && t.providerId !== model.providerId)
						throw new UserError("Start a new Main to switch provider.");
					await bb.sdk.threads.update({
						threadId: main,
						model: model.model,
						reasoningLevel: model.reasoningLevel,
					} as never);
				}
				return rt.board.setConfig({ mainModel: model });
			}),
		"orders.post": ({ text, after, clientId }) => user(() => rt.board.postOrders(text, after, clientId)),
		"projects.update": ({ projectId, ...patch }) =>
			user(async () => {
				const host = (await hostProjects()).find((x) => x.id === projectId);
				const known = rt.board.p.projectById.get(projectId);
				if (!host && !known) throw new UserError(`bb has no project ${projectId}.`);
				return rt.board.setProject(projectId, known?.name ?? host!.name, patch);
			}),
		"threads.candidates": async ({ query }) => {
			const [threads, projects] = await Promise.all([
				bb.sdk.threads.list({ includeHidden: false, limit: 200 } as never) as unknown as Promise<
					{ id: ThreadId; title?: string | null; titleFallback?: string | null; projectId: string }[]
				>,
				hostProjects().catch(() => []),
			]);
			const names = new Map(projects.map((x) => [x.id, x.name]));
			const q = query.trim().toLowerCase();
			return {
				threads: threads
					.map((t) => ({
						id: t.id,
						title: t.title ?? t.titleFallback ?? t.id,
						project: names.get(t.projectId) ?? null,
					}))
					.filter((t) => !q || `${t.title} ${t.id}`.toLowerCase().includes(q))
					.slice(0, 100),
			};
		},
		"providers.catalog": async () => {
			const available = (await bb.sdk.providers.list()) as unknown as { id: string; displayName: string }[];
			const results = await Promise.allSettled(
				available.map(async (x) => {
					const c = (await bb.sdk.providers.models({ providerId: x.id, preferCached: true } as never)) as unknown as {
						models: { model: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[];
					};
					return {
						id: x.id,
						name: x.displayName,
						models: c.models.map((m) => ({
							id: m.model,
							reasoning: m.supportedReasoningEfforts.map((r) => r.reasoningEffort),
						})),
					};
				}),
			);
			return { providers: results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])) };
		},

		"setup.status": () => rt.status(),
		"setup.provision": () => user(() => rt.provision()),
		"setup.import": ({ dryRun, board, db }) =>
			user(() => {
				if (!db) throw new UserError("Give the path to a copy of the old database.");
				return rt.migrate({ db, board, dryRun });
			}),
		"setup.reconcile": ({ board, db }) =>
			user(() => {
				if (!db) throw new UserError("Give the path to a copy of the old database.");
				return rt.migrate({ db, board, dryRun: false, reconcileOnly: true });
			}),
		"setup.switch": (patch) => user(() => rt.switch(patch)),
	});
}
