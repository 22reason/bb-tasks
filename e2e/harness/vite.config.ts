import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// A local page that mounts the app's slots with the SDK's test runtime and the
// fixture board, so the surfaces render without bb (screenshots, browser perf).
export default defineConfig({
	root: fileURLToPath(new URL(".", import.meta.url)),
	server: {
		port: Number(process.env.HARNESS_PORT ?? 5199),
		strictPort: true,
		host: "127.0.0.1",
	},
	esbuild: { jsx: "automatic", target: "es2022" },
	build: { target: "es2022" },
	optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
