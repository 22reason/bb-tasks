// The plugin's one HTTP route: an OB attachment that an item or task offers as a material,
// streamed with the plugin's bot token so the browser never holds an OB token. Local auth
// (bb's own app origin). Only images, Markdown and plain text come back inline; everything else,
// HTML and SVG included, is a download under a sandboxing CSP, so a file an agent attached can't
// run script on bb's origin.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ATTACHMENT_ROUTE } from "../shared/contract";
import { UserError } from "./board/board";
import { isObError } from "./board/client";
import type { Runtime } from "./runtime";

const INLINE_IMAGE = /^image\/(?:png|jpeg|gif|webp|avif)$/;
const INLINE_TEXT = /\.(?:md|markdown|mdx|txt|log|csv|tsv|json|ya?ml|toml)$/i;

/** What the route answers with for a file: its content type and whether it shows inline. */
export function servedAs(name: string, type: string, download: boolean): { type: string; inline: boolean } {
	const t = type.toLowerCase();
	if (!download && INLINE_IMAGE.test(t)) return { type: t, inline: true };
	if (!download && (INLINE_TEXT.test(name) || t === "text/plain" || t === "text/markdown"))
		return { type: "text/plain; charset=utf-8", inline: true };
	return { type: "application/octet-stream", inline: false };
}

/** RFC 6266 with an ASCII fallback. */
export function disposition(name: string, inline: boolean): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
	return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function fail(status: number, message: string): Response {
	return new Response(JSON.stringify({ error: message }), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

export function registerFiles(bb: BbPluginApi, rt: Runtime) {
	bb.http.route("GET", ATTACHMENT_ROUTE, async (c) => {
		const url = new URL(c.req.url);
		const on = url.searchParams.get("on") ?? "";
		const id = url.searchParams.get("id") ?? "";
		const download = url.searchParams.get("download") === "1";
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(on) || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
			return fail(400, "Give on=<item or task id> and id=<attachment id>.");
		const board = rt.maybeBoard;
		if (!board) return fail(503, "OB isn't connected.");
		try {
			const { res, name, type } = await board.attachment(on, id, c.req.header("range") ?? null, c.req.raw.signal);
			const served = servedAs(name, type, download);
			const headers = new Headers({
				"content-type": served.type,
				"content-disposition": disposition(name, served.inline),
				"x-content-type-options": "nosniff",
				"content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
				"cache-control": "private, max-age=300",
				"accept-ranges": "bytes",
			});
			for (const h of ["content-length", "content-range", "etag", "last-modified"]) {
				const v = res.headers.get(h);
				if (v) headers.set(h, v);
			}
			return new Response(res.body, { status: res.status, headers });
		} catch (error) {
			if (error instanceof UserError) return fail(404, error.message);
			if (isObError(error) && (error.status === 404 || error.status === 416))
				return fail(error.status, "OB has no such file for this item or task.");
			rt.log("bb Tasks: attachment download failed", error);
			return fail(502, "OB didn't send the file. Try again.");
		}
	});
}
