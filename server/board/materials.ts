// What a task or an item points at, as files and links the user can open from any device.
// Pure: the caller hands in the messages and a machine directory; nothing here reads a disk.
//
// Sources, per message of the thread (the root first):
//   - bb.ask evidence entries with `path` or `url`;
//   - absolute file paths in the text (`/Users/ada/notes/Plan.md`), and a quoted bare file
//     name ("Plan - sources.md") of the same kind right next to one, when the text names exactly
//     one folder;
//   - OB attachments on the message.
//
// The machine that holds a path, first that applies:
//   1. explicit: an evidence path written `<machine>:/abs/path`, else a `host` label on the
//      message, else a `host` label on the root;
//   2. a thread: the evidence entry's `thread`, the message's `thread` label (outcome replies),
//      then the threads the caller names (the item's filer, the task's owner, the orchestrator);
//   3. main.
//
// Safety: only paths the task or item itself names, only files (a name with an extension, never
// a folder), never a credential-like file or anything in a credential-like folder, matched on the
// path as a case-insensitive file system reads it. denied() holds the list;
// tests/unit/materials.test.ts keeps it honest. The plugin never reads a disk, so a symlink to a
// denied file under an allowed name is for bb's file reader to refuse.

import type { Evidence, Material, MaterialMachine, MaterialView, MessageId, ThreadId } from "../../shared/model";

export type MachineRef = { hostId: string; name: string };

/** What bb knows about its machines. Sync: the server keeps a directory in memory. */
export interface MachineInfo {
	byName(name: string): MachineRef | null;
	ofThread(thread: ThreadId): MachineRef | null;
	main(): MachineRef | null;
}
export const NO_MACHINES: MachineInfo = { byName: () => null, ofThread: () => null, main: () => null };

export type WireAttachment = { id: string; name: string; type: string; size: number };

/** One message's worth of places a material can come from. */
export type MaterialSource = {
	messageId: MessageId;
	/** How the UI names where it came from: "Description", "Reply by you". */
	from: string;
	/** Prose to scan for paths: the description, the ask, why, steps, details, a reply. */
	texts: string[];
	evidence: Evidence[];
	labels: Record<string, string>;
	attachments: WireAttachment[];
};

export type MaterialContext = {
	/**
	 * The item or task the sources belong to. An attachment opens through it, wherever in the
	 * thread it sits: the attachment route serves only what this root offers.
	 */
	rootId: MessageId;
	machines: MachineInfo;
	/** The root's labels: a `host` label there applies to the whole thread. */
	rootLabels: Record<string, string>;
	/** Threads to try, in order, for a path with no explicit machine. */
	threads: (ThreadId | null | undefined)[];
};

export const HOST_LABEL = "host";
/** Outcome replies name the thread that did the work. */
export const THREAD_LABEL = "thread";
export const MAX_MATERIALS = 50;

// ---- safety ----------------------------------------------------------------------------------

// Matched against the folded path (see fold), so `.SSH`, `.awſ` and a fullwidth `ｓecret` count.
const DENIED_DIRS = new Set([
	".ssh",
	".aws",
	".azure",
	".gnupg",
	".gpg",
	".kube",
	".docker",
	".codex",
	".password-store",
	".1password",
	".git",
	"keychains",
]);
/** Two-segment folders: `.config/gh` and friends. */
const DENIED_CONFIG = new Set(["gh", "gcloud"]);
/**
 * A credential stem anywhere in a word denies it (`passwordlist`, `secretkey`, `accesstoken`), so
 * the default stays on the safe side. Only the everyday words in BENIGN_WORDS pass.
 */
const CREDENTIAL_STEM = /credential|secret|token|passw|apikey/g;
const BENIGN_WORDS = new Set([
	"tokenize",
	"tokenizer",
	"tokenizers",
	"tokenized",
	"tokenizes",
	"tokenizing",
	"tokenization",
	"tokenise",
	"tokeniser",
	"tokenisers",
	"tokenised",
	"tokenises",
	"tokenising",
	"tokenisation",
	"secretary",
	"secretaries",
	"secretarial",
	"secretariat",
	"secretariats",
]);

/** Whether a stem sits in `word`, or, for a joined pair, crosses the join at `join` (`pass|word`). */
function hasStem(word: string, join?: number): boolean {
	for (const m of word.matchAll(CREDENTIAL_STEM)) {
		const start = m.index ?? 0;
		if (join === undefined || (start < join && start + m[0].length > join)) return true;
	}
	return false;
}
const DENIED_NAMES: RegExp[] = [
	/^\.env/,
	/\.env$/,
	/^\.npmrc$/,
	/^\.netrc$/,
	/^\.pgpass$/,
	/^\.pypirc$/,
	/^\.htpasswd$/,
	/^\.git-credentials$/,
	/^\.claude\.json/,
	/^auth\.json$/,
	/^id_(?:rsa|dsa|ecdsa|ed25519)/,
	/service[-_]?account|adminsdk/,
	/\.(?:pem|key|p12|pfx|jks|keystore|keychain|keychain-db|kdbx|ovpn|gpg|asc)$/,
];

/**
 * A name as a case-insensitive file system reads it. NFKC folds compatibility forms (`ſ` to `s`,
 * fullwidth letters, the Kelvin sign), then lower case, then `ß` to `ss` (`ẞ` lowercases to `ß`),
 * which APFS's full case folding does too. APFS opens `.awſ/x.json` and `.ßh/x.json` as
 * `.aws/x.json` and `.ssh/x.json`, so the deny rules match this, never the raw text.
 */
export function fold(text: string): string {
	return text.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").normalize("NFKC");
}

/**
 * Whether one path segment holds a credential word. Words split at anything that isn't a letter
 * or a digit, and at a lower-to-upper case change (`accessToken`). A word holding a stem counts
 * unless it is an everyday word (`tokenizer`, `secretary`). A stem split across two neighbours
 * (`api-key`, `Pass Word`) counts too. Both the raw and the case-split forms are checked, so
 * `PassWord` and `paẞword` count.
 */
export function credentialWords(segment: string): boolean {
	const base = segment.normalize("NFKC").replace(/[ßẞ]/g, "ss");
	const camel = base.replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
	for (const form of [base, camel]) {
		const words = fold(form).split(/[^a-z0-9]+/).filter(Boolean);
		for (let i = 0; i < words.length; i++) {
			const word = words[i]!;
			if (!BENIGN_WORDS.has(word) && hasStem(word)) return true;
			if (i > 0 && hasStem(words[i - 1]! + word, words[i - 1]!.length)) return true;
		}
	}
	return false;
}

/** A credential-like file name, by its name alone. */
export function deniedName(name: string): boolean {
	const n = fold(name);
	return DENIED_NAMES.some((re) => re.test(n)) || credentialWords(name);
}

/**
 * A credential-like path: a denied name, a credential word in any folder, or anything under a
 * denied folder.
 */
export function denied(path: string): boolean {
	const raw = path.split("/").filter(Boolean);
	if (raw.some(credentialWords)) return true;
	const segments = fold(path).split("/").filter(Boolean);
	if (deniedName(raw[raw.length - 1] ?? "") || deniedName(segments[segments.length - 1] ?? "")) return true;
	for (let i = 0; i < segments.length - 1; i++) {
		const s = segments[i]!;
		if (DENIED_DIRS.has(s)) return true;
		if (s === ".config" && DENIED_CONFIG.has(segments[i + 1] ?? "")) return true;
	}
	return false;
}

/** An absolute path to a file, normalized, no traversal: what a material may point at. */
export function filePath(path: string): boolean {
	if (path.length > 1024 || !path.startsWith("/") || path.endsWith("/")) return false;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
	if (/[\u0000-\u001f\u007f]/.test(path) || path.includes("//")) return false;
	const segments = path.slice(1).split("/");
	if (segments.some((s) => s === "." || s === ".." || s.trim() !== s || !s)) return false;
	const name = segments[segments.length - 1]!;
	// A file has a name and an extension. A folder, or a name like "Makefile", isn't a material.
	return /^[^.].*\.[A-Za-z0-9]{1,10}$/.test(name);
}

/** A path the plugin may offer: a file, and not credential-like. */
export function allowedPath(path: string): boolean {
	return filePath(path) && !denied(path);
}

// ---- reading text ------------------------------------------------------------------------------

// A path starts at a slash after a space, a quote, a bracket or emphasis, and ends at the first
// extension followed by a space, punctuation, a closing quote or the end. Folders may hold
// spaces ("Case studies"), so the shortest such run wins: "/a/b c.md, d" -> "/a/b c.md".
const PATH = /(?<=^|[\s"'`“‘(<[{*_])\/[^\n"'`“”‘’<>|]*?\.[A-Za-z0-9]{1,10}(?=$|[\s"'`”’)>\]},;:!?*_]|\.(?:\s|$))/g;
// A file name alone, in quotes or backticks: "Northwind - sources.md".
const BARE = /["'`“‘]([^\n"'`“”‘’/\\<>|]{1,200}?\.[A-Za-z0-9]{1,10})["'`”’]/g;

/** Absolute file paths in a text, in order, without repeats. */
export function pathsIn(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(PATH)) {
		const path = m[0];
		// A space next to a slash is prose around a folder ("/out/ with report.md"), not a name.
		if (/ \/|\/ /.test(path)) continue;
		if (filePath(path) && !out.includes(path)) out.push(path);
	}
	return out;
}

/** How far, in characters on the same line, a quoted name may sit from the path it joins. */
const BARE_REACH = 160;

/**
 * Quoted bare file names in a text, resolved against the one folder its absolute paths name.
 * A name joins that folder only when it sits next to one of those paths (the same line, within
 * BARE_REACH characters) and reads as the same kind of file (the same view, or the same
 * extension): `…/Rand.md, sources in "Rand - sources.md"` joins; a `'package.json'` two sentences
 * after `…/plan.md` doesn't. Two folders, or none, and a bare name stays unresolved.
 */
export function barePathsIn(text: string, paths: string[] = pathsIn(text)): string[] {
	const dirs = new Set(paths.map((p) => p.slice(0, p.lastIndexOf("/"))));
	if (dirs.size !== 1) return [];
	const dir = [...dirs][0]!;
	const spots = [...text.matchAll(PATH)]
		.filter((m) => paths.includes(m[0]))
		.map((m) => ({ start: m.index!, end: m.index! + m[0].length, path: m[0] }));
	const out: string[] = [];
	for (const m of text.matchAll(BARE)) {
		const name = m[1]!.trim();
		if (!name || name !== m[1] || name.startsWith(".")) continue;
		const start = m.index!;
		const end = start + m[0].length;
		const near = spots.some((p) => {
			const gap = start >= p.end ? text.slice(p.end, start) : end <= p.start ? text.slice(end, p.start) : null;
			return gap !== null && gap.length <= BARE_REACH && !gap.includes("\n") && sameKind(name, baseName(p.path));
		});
		if (!near) continue;
		const path = `${dir}/${name}`;
		if (filePath(path) && !paths.includes(path) && !out.includes(path)) out.push(path);
	}
	return out;
}

const extOf = (name: string) => /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase() ?? "";

function sameKind(a: string, b: string): boolean {
	const view = viewOf(a);
	return extOf(a) === extOf(b) || (view !== "other" && view !== "text" && view === viewOf(b));
}

// ---- views -------------------------------------------------------------------------------------

const EXT_VIEW: Record<string, MaterialView> = {
	md: "markdown",
	markdown: "markdown",
	mdx: "markdown",
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
	avif: "image",
	svg: "image",
	html: "html",
	htm: "html",
	csv: "csv",
	tsv: "csv",
	pdf: "pdf",
	txt: "text",
	log: "text",
	json: "text",
	yaml: "text",
	yml: "text",
	toml: "text",
};

export function viewOf(name: string, type?: string | null): MaterialView {
	const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase();
	const byExt = ext ? EXT_VIEW[ext] : undefined;
	if (byExt) return byExt;
	const t = (type ?? "").toLowerCase();
	if (t === "text/markdown") return "markdown";
	if (/^image\/(?:png|jpeg|gif|webp|avif|svg\+xml)$/.test(t)) return "image";
	if (t === "text/csv") return "csv";
	if (t === "application/pdf") return "pdf";
	if (t.startsWith("text/")) return "text";
	return "other";
}

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

// ---- machines ----------------------------------------------------------------------------------

const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `laptop:/Users/x/a.md` -> laptop and the path; a plain path has no host. */
export function splitHostPath(raw: string): { host: string | null; path: string } {
	const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):(\/.*)$/.exec(raw.trim());
	return m ? { host: m[1]!, path: m[2]! } : { host: null, path: raw.trim() };
}

export function resolveMachine(
	explicit: string | null | undefined,
	threads: (ThreadId | null | undefined)[],
	machines: MachineInfo,
): MaterialMachine {
	const name = explicit?.trim();
	if (name && MACHINE.test(name)) {
		const found = machines.byName(name);
		return { hostId: found?.hostId ?? null, name: found?.name ?? name, via: "explicit" };
	}
	const seen = new Set<string>();
	for (const thread of threads) {
		if (!thread || seen.has(thread)) continue;
		seen.add(thread);
		const found = machines.ofThread(thread);
		if (found) return { ...found, via: "thread" };
	}
	const main = machines.main();
	return { hostId: main?.hostId ?? null, name: main?.name ?? "main", via: "main" };
}

// ---- derivation --------------------------------------------------------------------------------

function safeUrl(raw: string): string | null {
	try {
		const u = new URL(raw.trim());
		if (u.protocol !== "https:" && u.protocol !== "http:") return null;
		if (u.username || u.password) return null;
		return u.toString();
	} catch {
		return null;
	}
}

function urlName(url: string): string {
	const u = new URL(url);
	const last = u.pathname.split("/").filter(Boolean).pop();
	return last ? `${u.host}/…/${decodeURIComponent(last)}` : u.host;
}

/** Every material the sources name, evidence first per message, without repeats. */
export function deriveMaterials(sources: MaterialSource[], ctx: MaterialContext): Material[] {
	const out: Material[] = [];
	const keys = new Set<string>();
	const add = (m: Material) => {
		if (keys.has(m.key) || out.length >= MAX_MATERIALS) return;
		keys.add(m.key);
		out.push(m);
	};
	const rootHost = ctx.rootLabels[HOST_LABEL] ?? null;
	const hostFile = (
		path: string,
		explicit: string | null,
		threads: (ThreadId | null | undefined)[],
		from: string,
		label: string | null,
	) => {
		if (!allowedPath(path)) return;
		const machine = resolveMachine(explicit, [...threads, ...ctx.threads], ctx.machines);
		const name = baseName(path);
		add({
			key: `host:${machine.hostId ?? machine.name}:${path}`,
			name,
			label: label && label !== name ? label : null,
			from,
			open: { is: "host", path, machine },
			view: viewOf(name),
		});
	};

	for (const s of sources) {
		const messageHost = s.labels[HOST_LABEL] ?? rootHost;
		const messageThread = s.labels[THREAD_LABEL] ?? null;
		for (const e of s.evidence) {
			if (e.path) {
				const { host, path } = splitHostPath(e.path);
				hostFile(path, host ?? messageHost, [e.thread, messageThread], "Evidence", e.label || null);
			}
			if (e.url) {
				const url = safeUrl(e.url);
				if (!url) continue;
				const name = e.label || urlName(url);
				add({ key: `url:${url}`, name, label: null, from: "Evidence", open: { is: "url", url }, view: "other" });
			}
		}
		for (const text of s.texts) {
			if (!text) continue;
			const paths = pathsIn(text);
			for (const path of [...paths, ...barePathsIn(text, paths)])
				hostFile(path, messageHost, [messageThread], s.from, null);
		}
		for (const a of s.attachments) {
			if (!a?.id || !a.name || deniedName(a.name)) continue;
			add({
				key: `attachment:${a.id}`,
				name: a.name,
				label: null,
				from: s.from,
				open: { is: "attachment", attachmentId: a.id, on: ctx.rootId, type: a.type, size: a.size },
				view: viewOf(a.name, a.type),
			});
		}
	}
	return out;
}

/** The attachment a material list offers under this id, else null: the route serves nothing else. */
export function offeredAttachment(
	materials: Material[],
	attachmentId: string,
): (Extract<Material["open"], { is: "attachment" }> & { name: string }) | null {
	for (const m of materials)
		if (m.open.is === "attachment" && m.open.attachmentId === attachmentId) return { ...m.open, name: m.name };
	return null;
}
