// bb's startup doesn't wait on OB: with OB unreachable the plugin factory returns at once,
// Setup and the live state read "retrying", and dispose() ends the retries.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "../../server";
import { rpcContract } from "../../shared/contract";

describe("startup with OB unreachable", () => {
	it("returns from the factory at once and shows the connection as retrying", async () => {
		const host = createFakePluginHost({
			pluginId: "bb-tasks",
			agentSkillIds: ["bb-board"],
			settings: {
				// Nothing listens on the discard port: every connect is refused, and retried.
				url: "http://127.0.0.1:9",
				board: "bb",
				userToken: "user-token",
				botToken: "bot-token",
			},
			sdk: {
				projects: { list: async () => [], get: async () => null },
				threads: { list: async () => [], get: async () => null },
			} as never,
		});
		const h = host.harness;
		const t0 = Date.now();
		await plugin(host.bb);
		expect(Date.now() - t0).toBeLessThan(2_000);

		const status = rpcContract["setup.status"].output.parse(await h.behavior.callRpc("setup.status", null));
		expect(status.live).toBe("retrying");
		expect(status.board).toBe("unreachable");
		// The lists read empty; a write says why it can't go yet.
		await expect(
			h.behavior.callRpc("inbox.answer", { id: "7", action: "done", clientId: "click-st01" }),
		).rejects.toThrow(/OB isn't reachable yet, bb Tasks keeps trying/);

		const d0 = Date.now();
		await h.lifecycle.dispose();
		expect(Date.now() - d0).toBeLessThan(2_000);
	}, 20_000);
});
