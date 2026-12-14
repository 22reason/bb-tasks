// bb Tasks on open-board (ADR 0001): a UI over the `bb` board. No SQLite, no agent tools.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerCli } from "./server/cli";
import { registerFiles } from "./server/files";
import { registerRpc } from "./server/rpc";
import { Runtime } from "./server/runtime";

export { rpcContract } from "./shared/contract";

export default async function plugin(bb: BbPluginApi) {
	const rt = new Runtime(bb);
	registerRpc(bb, rt);
	registerCli(bb, rt);
	registerFiles(bb, rt);
	await rt.start();
}
