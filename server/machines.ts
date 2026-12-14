// bb's machines as the materials see them: name <-> host id, and each thread's machine through
// its environment. Kept in memory and filled from bb.sdk; a lookup that isn't cached yet answers
// null now, fetches in the background and calls onChange, so the views refetch with the machine.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ThreadId } from "../shared/model";
import type { ThreadCache } from "./bbside";
import type { MachineInfo, MachineRef } from "./board/materials";

const REFRESH_MS = 10 * 60_000;

export class MachineDirectory implements MachineInfo {
	private hosts = new Map<string, MachineRef>();
	private primary: string | null = null;
	/** environment id -> host id; null: bb doesn't know it. */
	private envHost = new Map<string, string | null>();
	private pending = new Set<string>();
	private loadedAt = 0;
	private loading: Promise<void> | null = null;
	onChange: () => void = () => {};

	constructor(
		private readonly bb: BbPluginApi,
		private readonly threads: ThreadCache,
		private readonly log: (message: string, error?: unknown) => void = () => {},
	) {}

	/** Hosts and the server's own machine. Cheap; runs at start and every 10 minutes on use. */
	refresh(): Promise<void> {
		this.loading ??= (async () => {
			try {
				const [hosts, config] = await Promise.all([
					this.bb.sdk.hosts.list(),
					this.bb.sdk.system.config().catch(() => null),
				]);
				this.hosts = new Map(
					(hosts as { id: string; name: string; lifecycle?: { phase?: string } }[])
						.filter((h) => h.lifecycle?.phase !== "destroyed")
						.map((h) => [h.id, { hostId: h.id, name: h.name }]),
				);
				this.primary = (config as { primaryHostId?: string | null } | null)?.primaryHostId ?? null;
				// Environments bb didn't know last time get another look.
				for (const [env, host] of this.envHost) if (host === null) this.envHost.delete(env);
				this.loadedAt = Date.now();
				this.onChange();
			} catch (error) {
				this.log("bb Tasks: listing machines failed", error);
			} finally {
				this.loading = null;
			}
		})();
		return this.loading;
	}

	private fresh() {
		if (Date.now() - this.loadedAt > REFRESH_MS && !this.loading) void this.refresh();
	}

	byName(name: string): MachineRef | null {
		this.fresh();
		const want = name.toLowerCase();
		for (const h of this.hosts.values()) if (h.name.toLowerCase() === want) return h;
		return null;
	}

	ofThread(thread: ThreadId): MachineRef | null {
		const env = this.threads.get(thread)?.t.environmentId;
		if (!env) return null;
		const hostId = this.envHost.get(env);
		if (hostId === undefined) {
			void this.lookup(env);
			return null;
		}
		return hostId ? (this.hosts.get(hostId) ?? null) : null;
	}

	main(): MachineRef | null {
		this.fresh();
		return this.byName("main") ?? (this.primary ? (this.hosts.get(this.primary) ?? null) : null);
	}

	private async lookup(environmentId: string) {
		if (this.pending.has(environmentId)) return;
		this.pending.add(environmentId);
		try {
			const env = (await this.bb.sdk.environments.get({ environmentId })) as { hostId?: string | null };
			this.envHost.set(environmentId, env.hostId ?? null);
		} catch (error) {
			this.envHost.set(environmentId, null);
			this.log(`bb Tasks: environment ${environmentId} has no machine`, error);
		} finally {
			this.pending.delete(environmentId);
		}
		this.onChange();
	}
}
