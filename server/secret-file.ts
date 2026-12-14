// Where a secret item's values go, and the one write that puts them there.
//
// The target comes from the OB item and bb: the requesting thread's environment gives the
// workspace and the machine, bb's thread storage location gives the storage folder. writeEnv is
// relative to the workspace (default .env), or absolute inside the workspace or the storage
// folder. That folder is the rootPath of every read and write, so bb's host daemon refuses a
// path whose real path, after symlinks, leaves it.
//
// bb's file API has no lstat. files.list lstat's the path it's given (followRootSymlink is
// always false from a plugin): a symlink -> "must not be a symlink", a file -> "is not a
// directory", a directory -> its list, nothing -> an empty list. files.read then tells a regular
// file from anything else, a directory from a missing path. Checked on bb 0.50.1.
//
// Errors are SecretFileError with fixed sentences: names, paths and machines, never a value and
// never the file's content.

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { assigned, DotenvError, reconcile } from "./dotenv";

export const DEFAULT_ENV = ".env";
/** Files the plugin reads to merge: bb's own secret form allows up to 10 MB; an env file is far smaller. */
const MAX_ENV_BYTES = 1024 * 1024;

export type SecretFileCode =
	| "no_workspace"
	| "bad_path"
	| "outside"
	| "symlink"
	| "not_file"
	| "no_folder"
	| "exists"
	| "not_text"
	| "too_large"
	| "conflict"
	| "unconfirmed"
	| "dotenv"
	| "host";

export class SecretFileError extends Error {
	constructor(
		readonly code: SecretFileCode,
		message: string,
	) {
		super(message);
		this.name = "SecretFileError";
	}
}

/** The thread's folders and machine, from bb. */
export type ThreadPlace = {
	hostId: string;
	machine: string | null;
	/** The environment's workspace, absolute; null when bb has none for it. */
	workspace: string | null;
	/** The thread's storage folder, absolute; null when bb has none. */
	storage: string | null;
};

/** Where the values go: an absolute path and the folder that confines it. */
export type SecretTarget = { hostId: string; machine: string | null; path: string; root: string };

const clean = (p: string) => posix.normalize(p).replace(/(.)\/+$/, "$1");
/** `child` strictly below `root`. */
function below(root: string, child: string): boolean {
	const rel = posix.relative(root, child);
	return rel !== "" && !rel.startsWith("..") && !posix.isAbsolute(rel);
}

/**
 * The env file for an item, as an absolute path and its root. Pure: refuses `..` anywhere, NUL,
 * `~`, a path that names a root itself, and an absolute path outside the workspace and storage.
 */
export function resolveTarget(writeEnv: string | null, place: ThreadPlace): SecretTarget {
	const raw = writeEnv?.trim() || DEFAULT_ENV;
	if (raw.includes("\0") || raw.startsWith("~"))
		throw new SecretFileError("bad_path", "The env file's path isn't one bb Tasks can use.");
	if (raw.split(/[/\\]/).includes(".."))
		throw new SecretFileError("bad_path", "The env file's path can't use .. to leave its folder.");
	const roots = [place.workspace, place.storage].filter((r): r is string => !!r && posix.isAbsolute(r)).map(clean);
	let path: string;
	let root: string | undefined;
	if (posix.isAbsolute(raw)) {
		path = clean(raw);
		root = roots.find((r) => below(r, path));
		if (!root)
			throw new SecretFileError(
				"outside",
				`${path} is outside the thread's workspace and storage folder. bb Tasks only writes inside them.`,
			);
	} else {
		if (!place.workspace || !posix.isAbsolute(place.workspace))
			throw new SecretFileError("no_workspace", "bb knows no workspace for the thread.");
		root = clean(place.workspace);
		path = clean(posix.join(root, raw));
		if (!below(root, path))
			throw new SecretFileError("bad_path", "The env file's path has to name a file in the workspace.");
	}
	return { hostId: place.hostId, machine: place.machine, path, root };
}

// ---- bb calls -----------------------------------------------------------------------------------

/** The bb file calls this needs, so tests can fake them. */
export type FileSdk = {
	files: {
		read(args: { hostId: string; path: string; rootPath?: string }): Promise<unknown>;
		write(args: {
			hostId: string;
			path: string;
			rootPath?: string;
			content: string;
			contentEncoding?: "utf8" | "base64";
			createParents?: boolean;
			expectedSha256?: string | null;
			mode?: number;
		}): Promise<unknown>;
		list(args: { hostId: string; path: string; limit?: number; includeHidden?: boolean }): Promise<unknown>;
	};
};

type Failure = { status: number | null; code: string | null; message: string };

/** What a bb SDK error says, read for its status, code and words. Never logged as a whole. */
function failure(error: unknown): Failure {
	const e = (error ?? {}) as { status?: unknown; code?: unknown; body?: { code?: unknown }; message?: unknown };
	return {
		status: typeof e.status === "number" ? e.status : null,
		code: typeof e.code === "string" ? e.code : typeof e.body?.code === "string" ? e.body.code : null,
		message: typeof e.message === "string" ? e.message : String(error),
	};
}
const missing = (f: Failure) => f.status === 404 || f.code === "ENOENT" || /Path does not exist/.test(f.message);

export type FileKind = "regular" | "missing" | "symlink" | "directory" | "other";

/** What sits at the path, without following a symlink there. */
export async function probe(sdk: FileSdk, target: SecretTarget): Promise<FileKind> {
	let listed: unknown[] | null = null;
	try {
		const r = (await sdk.files.list({ hostId: target.hostId, path: target.path, limit: 1, includeHidden: true })) as {
			files?: unknown[];
		};
		listed = Array.isArray(r?.files) ? r.files : [];
	} catch (error) {
		const f = failure(error);
		if (/must not be a symlink/.test(f.message)) return "symlink";
		if (/is not a directory/.test(f.message)) return "regular";
		throw hostError(target);
	}
	if (listed.length > 0) return "directory";
	try {
		await sdk.files.read({ hostId: target.hostId, path: target.path, rootPath: target.root });
		// An empty listing and a readable file: something bb lists as nothing, but reads. Refuse it.
		return "other";
	} catch (error) {
		const f = failure(error);
		if (missing(f)) return "missing";
		if (/is a directory/.test(f.message)) return "directory";
		if (/escapes read root/.test(f.message)) throw outside(target);
		throw hostError(target);
	}
}

const hostError = (t: SecretTarget) =>
	new SecretFileError("host", `bb Tasks couldn't check ${t.path}${t.machine ? ` on ${t.machine}` : ""}. Try again.`);
const outside = (t: SecretTarget) =>
	new SecretFileError(
		"outside",
		`${t.path} leads outside the thread's folders through a symlink. bb Tasks only writes inside them.`,
	);

function refuseKind(kind: FileKind, t: SecretTarget) {
	if (kind === "symlink")
		throw new SecretFileError("symlink", `${t.path} is a symlink. bb Tasks never writes through one.`);
	if (kind === "directory" || kind === "other")
		throw new SecretFileError("not_file", `${t.path} isn't a regular file.`);
}

/** The file now: content and sha256, or empty and null when it's missing. Content stays in the caller. */
async function snapshot(sdk: FileSdk, t: SecretTarget): Promise<{ content: string; sha256: string | null }> {
	try {
		const r = (await sdk.files.read({ hostId: t.hostId, path: t.path, rootPath: t.root })) as {
			content?: unknown;
			contentEncoding?: unknown;
			sha256?: unknown;
			sizeBytes?: unknown;
		};
		if (typeof r.sizeBytes === "number" && r.sizeBytes > MAX_ENV_BYTES)
			throw new SecretFileError("too_large", `${t.path} is too large for an env file.`);
		if (r.contentEncoding !== "utf8" || typeof r.content !== "string" || typeof r.sha256 !== "string")
			throw new SecretFileError("not_text", `${t.path} isn't a text file.`);
		return { content: r.content, sha256: r.sha256 };
	} catch (error) {
		if (error instanceof SecretFileError) throw error;
		const f = failure(error);
		if (missing(f)) return { content: "", sha256: null };
		if (/escapes read root/.test(f.message)) throw outside(t);
		if (/not a regular file|is a directory/.test(f.message))
			throw new SecretFileError("not_file", `${t.path} isn't a regular file.`);
		throw hostError(t);
	}
}

function refuseExisting(found: string[], t: SecretTarget) {
	if (found.length)
		throw new SecretFileError(
			"exists",
			`${t.path} already sets ${found.join(", ")}, and this item doesn't ask to replace ${found.length > 1 ? "them" : "it"}.`,
		);
}

/**
 * Checks before the input opens: the file is regular or missing, and without overwrite none of
 * the names has a line. Reads the file to look for names and drops the content at once.
 */
export async function precheck(
	sdk: FileSdk,
	t: SecretTarget,
	names: readonly string[],
	overwrite: boolean,
): Promise<{ exists: boolean; present: string[] }> {
	const kind = await probe(sdk, t);
	refuseKind(kind, t);
	if (kind === "missing") await folderExists(sdk, t);
	const snap = await snapshot(sdk, t);
	let present: string[];
	try {
		present = assigned(snap.content, names);
	} catch (error) {
		throw dotenvError(error);
	}
	if (!overwrite) refuseExisting(present, t);
	return { exists: snap.sha256 !== null, present };
}

/** A missing file needs its folder: bb Tasks never creates one. bb reads a folder as "is a directory". */
async function folderExists(sdk: FileSdk, t: SecretTarget) {
	const folder = posix.dirname(t.path);
	if (folder === t.root) return;
	try {
		await sdk.files.read({ hostId: t.hostId, path: folder, rootPath: t.root });
	} catch (error) {
		const f = failure(error);
		if (/is a directory/.test(f.message)) return;
		if (missing(f))
			throw new SecretFileError(
				"no_folder",
				`The folder for ${t.path} doesn't exist${t.machine ? ` on ${t.machine}` : ""}. bb Tasks doesn't create folders.`,
			);
		if (/escapes read root/.test(f.message)) throw outside(t);
		throw hostError(t);
	}
	throw new SecretFileError("not_file", `${folder} isn't a folder.`);
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function dotenvError(error: unknown): SecretFileError {
	if (error instanceof DotenvError) return new SecretFileError("dotenv", error.message);
	return new SecretFileError("dotenv", "bb Tasks couldn't merge the env file.");
}

/**
 * The write: probe, read, overwrite rule, merge, files.write with rootPath, mode 600 and the
 * sha it read. Confirmed when the sha256 bb reports for the written file is the sha256 of the
 * content bb Tasks built, which has a line for every name. Nothing is read back. Returns names only.
 */
export async function writeSecrets(
	sdk: FileSdk,
	t: SecretTarget,
	values: Readonly<Record<string, string>>,
	overwrite: boolean,
): Promise<{ replaced: string[]; added: string[] }> {
	refuseKind(await probe(sdk, t), t);
	const snap = await snapshot(sdk, t);
	const names = Object.keys(values);
	let merged: ReturnType<typeof reconcile>;
	try {
		if (!overwrite) refuseExisting(assigned(snap.content, names), t);
		merged = reconcile(snap.content, values);
	} catch (error) {
		if (error instanceof SecretFileError) throw error;
		throw dotenvError(error);
	}
	const want = sha256(merged.content);
	let result: { outcome?: unknown; sha256?: unknown };
	try {
		result = (await sdk.files.write({
			hostId: t.hostId,
			path: t.path,
			rootPath: t.root,
			content: merged.content,
			contentEncoding: "utf8",
			createParents: false,
			expectedSha256: snap.sha256,
			mode: 0o600,
		})) as { outcome?: unknown; sha256?: unknown };
	} catch (error) {
		const f = failure(error);
		if (missing(f))
			throw new SecretFileError(
				"no_folder",
				`The folder for ${t.path} doesn't exist${t.machine ? ` on ${t.machine}` : ""}. bb Tasks doesn't create folders.`,
			);
		if (/escapes write root/.test(f.message)) throw outside(t);
		if (/is a directory|Cannot write file/.test(f.message))
			throw new SecretFileError("not_file", `${t.path} isn't a regular file.`);
		throw new SecretFileError(
			"host",
			`bb couldn't write ${t.path}${t.machine ? ` on ${t.machine}` : ""}. Nothing was written. Try again.`,
		);
	}
	if (result.outcome === "conflict")
		throw new SecretFileError("conflict", `${t.path} changed while bb Tasks wrote it. Nothing was written. Try again.`);
	if (result.outcome !== "written" || result.sha256 !== want)
		throw new SecretFileError(
			"unconfirmed",
			`bb didn't confirm what it wrote to ${t.path}. Check the file before you fill it in again.`,
		);
	return { replaced: merged.replaced, added: merged.added };
}
