// Reads with a small shared cache per RPC client. Each read names the change
// scopes it shows; a `changed` event refetches only reads that are mounted and
// share a scope, so a page refetches what is on screen. Reads don't filter by
// `ids`: a new reply or item names only its own id, which an open thread or task
// page doesn't have yet, and a single extra refetch is cheaper than a miss.
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import {
	useRealtime,
	useRealtimeConnectionState,
	useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import {
	CHANGE_SCOPES,
	CHANGED_CHANNEL,
	type ChangeScope,
	type Changed,
	type Live,
	type RpcContract,
} from "../shared/contract";
import { AnswerQueue } from "../lib/pending";
import { errorText } from "../lib/format";

export type Rpc = PluginRpcClient<RpcContract>;

type Snapshot<T> = {
	data: T | undefined;
	error: string | null;
	fetching: boolean;
};

type Resource<T> = {
	scopes: readonly ChangeScope[];
	snapshot: Snapshot<T>;
	listeners: Set<() => void>;
	load: () => Promise<T>;
	pending: Promise<void> | null;
	stale: boolean;
	loadedAt: number;
	refresh: () => Promise<void>;
};

type ClientState = {
	resources: Map<string, Resource<unknown>>;
	live: { value: Live | null; listeners: Set<() => void> };
	queue: AnswerQueue | null;
};

const clients = new WeakMap<Rpc, ClientState>();

function stateFor(rpc: Rpc): ClientState {
	let state = clients.get(rpc);
	if (!state) {
		state = {
			resources: new Map(),
			live: { value: null, listeners: new Set() },
			queue: null,
		};
		clients.set(rpc, state);
	}
	return state;
}

function makeResource<T>(
	load: () => Promise<T>,
	scopes: readonly ChangeScope[],
): Resource<T> {
	const resource: Resource<T> = {
		scopes,
		load,
		listeners: new Set(),
		stale: true,
		loadedAt: 0,
		pending: null,
		snapshot: { data: undefined, error: null, fetching: false },
		refresh: () => {
			if (resource.pending) {
				resource.stale = true;
				return resource.pending;
			}
			resource.stale = false;
			resource.snapshot = { ...resource.snapshot, fetching: true };
			for (const listener of resource.listeners) listener();
			resource.pending = Promise.resolve()
				.then(() => resource.load())
				.then(
					(data) => {
						resource.loadedAt = Date.now();
						resource.snapshot = { data, error: null, fetching: false };
					},
					(cause: unknown) => {
						resource.snapshot = {
							...resource.snapshot,
							error: errorText(cause),
							fetching: false,
						};
					},
				)
				.finally(() => {
					resource.pending = null;
					for (const listener of resource.listeners) listener();
					if (resource.stale && resource.listeners.size)
						void resource.refresh();
				});
			return resource.pending;
		},
	};
	return resource;
}

export function readChanged(payload: unknown): Changed | null {
	if (!payload || typeof payload !== "object") return null;
	const value = payload as Partial<Changed>;
	if (!Array.isArray(value.scopes)) return null;
	return {
		scopes: value.scopes.filter((scope): scope is ChangeScope =>
			(CHANGE_SCOPES as readonly string[]).includes(scope),
		),
		ids: Array.isArray(value.ids)
			? value.ids.filter((id) => typeof id === "string")
			: [],
		live: typeof value.live === "string" ? value.live : "live",
		at: typeof value.at === "number" ? value.at : Date.now(),
	};
}

/** Marks matching reads stale and refetches the mounted ones. */
export function invalidate(rpc: Rpc, scopes: readonly ChangeScope[]) {
	for (const resource of stateFor(rpc).resources.values()) {
		if (!resource.scopes.some((scope) => scopes.includes(scope))) continue;
		if (resource.stale && !resource.listeners.size) continue;
		resource.stale = true;
		queueMicrotask(() => {
			if (resource.listeners.size && !resource.pending) void resource.refresh();
		});
	}
}

export function setLive(rpc: Rpc, live: Live) {
	const state = stateFor(rpc).live;
	if (state.value === live) return;
	state.value = live;
	for (const listener of state.listeners) listener();
}

/** The server's link to OB's event feed, from overview and every `changed`. */
export function useLive(): Live | null {
	const rpc = useRpc<RpcContract>();
	const state = stateFor(rpc).live;
	return useSyncExternalStore(
		useCallback(
			(listener: () => void) => {
				state.listeners.add(listener);
				return () => {
					state.listeners.delete(listener);
				};
			},
			[state],
		),
		() => state.value,
		() => state.value,
	);
}

/** Listens once per mounted slot: invalidates reads and tracks the live state. */
function useChangedFeed(rpc: Rpc, scopes: readonly ChangeScope[]) {
	useRealtime(CHANGED_CHANNEL, (payload) => {
		const changed = readChanged(payload);
		if (!changed) return;
		setLive(rpc, changed.live);
		invalidate(rpc, changed.scopes);
	});
	const connection = useRealtimeConnectionState();
	const previous = useRef(connection);
	useEffect(() => {
		// Events may have been missed while the socket was down.
		if (connection === "connected" && previous.current !== "connected")
			invalidate(rpc, scopes);
		previous.current = connection;
	}, [connection, rpc, scopes]);
}

export type Read<T> = Snapshot<T> & {
	loading: boolean;
	refetch: () => Promise<void>;
	rpc: Rpc;
};

export function useRead<T>(
	key: string,
	load: (rpc: Rpc) => Promise<T>,
	scopes: readonly ChangeScope[],
	options: { enabled?: boolean } = {},
): Read<T> {
	const enabled = options.enabled ?? true;
	const rpc = useRpc<RpcContract>();
	const resource = useMemo(() => {
		const cache = stateFor(rpc).resources;
		const existing = cache.get(key);
		// One loader per key; only the erased cache entry is cast.
		if (existing) return existing as Resource<T>;
		const next = makeResource(() => load(rpc), scopes);
		cache.set(key, next as Resource<unknown>);
		return next;
	}, [rpc, key]);
	resource.load = () => load(rpc);
	const subscribe = useCallback(
		(listener: () => void) => {
			if (!enabled) return () => {};
			resource.listeners.add(listener);
			return () => {
				resource.listeners.delete(listener);
			};
		},
		[enabled, resource],
	);
	const snapshot = useSyncExternalStore(
		subscribe,
		() => resource.snapshot,
		() => resource.snapshot,
	);
	useEffect(() => {
		if (
			enabled &&
			(resource.stale || Date.now() - resource.loadedAt > 2000) &&
			!resource.pending
		)
			void resource.refresh();
	}, [resource, enabled]);
	useChangedFeed(rpc, scopes);
	return {
		...snapshot,
		loading: enabled && snapshot.data === undefined && snapshot.error === null,
		refetch: resource.refresh,
		rpc,
	};
}

const OVERVIEW_SCOPES: ChangeScope[] = [
	"inbox",
	"tasks",
	"config",
	"projects",
	"tree",
	"setup",
];

export function useOverview() {
	const read = useRead(
		"overview",
		(rpc) => rpc.call("overview", null),
		OVERVIEW_SCOPES,
	);
	const rpc = read.rpc;
	const live = read.data?.live;
	useEffect(() => {
		if (live) setLive(rpc, live);
	}, [rpc, live]);
	return read;
}

/** The one answer queue for this RPC client; a landed answer refetches the inbox. */
export function useAnswerQueue(): AnswerQueue {
	const rpc = useRpc<RpcContract>();
	const state = stateFor(rpc);
	if (!state.queue)
		state.queue = new AnswerQueue(() =>
			invalidate(rpc, ["inbox", "tasks", "tree", "config"]),
		);
	const queue = state.queue;
	useEffect(() => {
		const flush = () => {
			if (document.visibilityState === "hidden") void queue.flush();
		};
		const leave = () => void queue.flush();
		document.addEventListener("visibilitychange", flush);
		window.addEventListener("pagehide", leave);
		return () => {
			document.removeEventListener("visibilitychange", flush);
			window.removeEventListener("pagehide", leave);
		};
	}, [queue]);
	return queue;
}

export function useQueueState(queue: AnswerQueue) {
	return useSyncExternalStore(queue.subscribe, queue.getState, queue.getState);
}

/** A write: runs it, then refetches the scopes it changed. */
export function useWrite() {
	const rpc = useRpc<RpcContract>();
	return useCallback(
		async <T>(
			run: (rpc: Rpc) => Promise<T>,
			scopes: readonly ChangeScope[],
		): Promise<T> => {
			const result = await run(rpc);
			invalidate(rpc, scopes);
			return result;
		},
		[rpc],
	);
}
