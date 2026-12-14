// The SDK's test runtime draws Markdown as its source text. This swaps in a
// GFM renderer so tests and the harness see links, emphasis and code the way
// bb's chat renderer draws them. Tests and the harness only; bb ships its own.
import { marked } from "marked";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";

function RenderedMarkdown({
	content,
	className,
}: {
	content: string;
	className?: string;
}) {
	const html = marked.parse(content, { async: false, gfm: true });
	return (
		<div
			data-testid="bb-markdown"
			className={className}
			// Fixture text only.
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	);
}

/** Call once before rendering; later renders keep it (the runtime object is shared). */
export function renderMarkdownForReal() {
	installTestPluginRuntime();
	const runtime = (
		globalThis as { __bbPluginRuntime?: { pluginSdkApp?: object } }
	).__bbPluginRuntime;
	if (!runtime?.pluginSdkApp) throw new Error("No test plugin runtime");
	Object.assign(runtime.pluginSdkApp, { Markdown: RenderedMarkdown });
}
