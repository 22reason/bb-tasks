// Materials: the files and links a task or an item points at, openable from any device.
// A file on a machine opens in bb's own file preview (bb reads it through that machine's daemon:
// Markdown renders, images show, anything else offers a download). An OB attachment comes
// through the plugin's route, which streams it with the plugin's token. A link opens with bb's
// URL preference. The viewer is a sheet: full screen on a phone, a large panel on a desktop.

import * as Dialog from "@radix-ui/react-dialog";
import {
	Markdown,
	experimental_FilePreview as FilePreview,
	experimental_saveFile as saveFile,
	useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalFilePreviewFile } from "@get-bb/plugin-sdk/app";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { attachmentUrl, PLUGIN_ID } from "../../shared/contract";
import type { Evidence, ItemKind, Material, MaterialView } from "../../shared/model";
import { useRead } from "../../hooks/data";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { Button, I, usePortalTheme } from "../tasks/parts";
import "./materials.css";

declare const __BB_PLUGIN_ID__: string | undefined;
const pluginId = () => (typeof __BB_PLUGIN_ID__ === "string" ? __BB_PLUGIN_ID__ : PLUGIN_ID);

/** Item kinds where the user checks a result: these should always carry materials. */
const CHECKS: readonly ItemKind[] = ["review", "approval", "action"];

const ICON: Record<MaterialView, string> = {
	markdown: "FileText",
	text: "FileText",
	csv: "FileText",
	html: "FileText",
	pdf: "Paperclip",
	image: "Paperclip",
	other: "Paperclip",
};

export function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The line under a material's name: where it lives, and where the task or item mentions it. */
export function whereText(m: Material): string {
	const open = m.open;
	const where =
		open.is === "host"
			? open.machine.hostId
				? `on ${open.machine.name}`
				: `on ${open.machine.name} (bb has no machine by that name)`
			: open.is === "attachment"
				? `on the board · ${sizeText(open.size)}`
				: safeHost(open.url);
	return `${where} · ${m.from}`;
}

function safeHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

const normalUrl = (url: string) => {
	try {
		return new URL(url).toString();
	} catch {
		return url;
	}
};

/** Evidence the Materials list doesn't already show: notes, threads, and paths it can't offer. */
export function evidenceNotes(evidence: Evidence[], materials: Material[]): Evidence[] {
	const paths = new Set<string>();
	const urls = new Set<string>();
	for (const m of materials) {
		if (m.open.is === "host") paths.add(m.open.path);
		if (m.open.is === "url") urls.add(m.open.url);
	}
	return evidence.filter((e) => {
		const path = e.path?.trim().replace(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}:(?=\/)/, "");
		if (path && paths.has(path)) return false;
		if (e.url && urls.has(normalUrl(e.url.trim()))) return false;
		return true;
	});
}

/**
 * The Materials section. `kind` marks an item: a review, approval or action item with nothing
 * to open says so, since the user can't check a result they can't see.
 */
export function Materials({
	materials,
	kind,
	compact = false,
}: {
	materials: Material[];
	kind?: ItemKind;
	compact?: boolean;
}) {
	const [open, setOpen] = useState<Material | null>(null);
	const navigate = useBbNavigate();
	const missing = !materials.length && kind !== undefined && CHECKS.includes(kind);
	if (!materials.length && !missing) return null;
	return (
		<section
			className={`obt-mat ${compact ? "obt-mat-compact" : ""}`}
			aria-label="Materials"
			data-materials={materials.length}
		>
			<h3 className="obt-label">Materials</h3>
			{missing ? (
				<p className="obt-small obt-muted obt-mat-missing">
					<I name="Info" size={12} /> Nothing to open yet. Reply to ask for the file
					or link you should check.
				</p>
			) : (
				<ul className="obt-mat-list">
					{materials.map((m) => {
						const dead = m.open.is === "host" && !m.open.machine.hostId;
						return (
							<li key={m.key}>
								<button
									type="button"
									className="obt-mat-row"
									disabled={dead}
									data-material={m.name}
									onClick={(event) => {
										event.stopPropagation();
										if (m.open.is === "url") navigate.openUrl(m.open.url);
										else setOpen(m);
									}}
								>
									<span className="obt-mat-icon">
										<I name={m.open.is === "url" ? "Link" : ICON[m.view]} size={14} />
									</span>
									<span className="obt-mat-text">
										<span className="obt-mat-name">{m.label ?? m.name}</span>
										<span className="obt-mat-where">
											{m.label ? `${m.name} · ` : ""}
											{whereText(m)}
										</span>
									</span>
									<I name={m.open.is === "url" ? "ExternalLink" : "ChevronRight"} size={14} />
								</button>
							</li>
						);
					})}
				</ul>
			)}
			<MaterialSheet material={open} onClose={() => setOpen(null)} />
		</section>
	);
}

/** For a held work task, whose Inbox row carries no materials: they come from its whole thread. */
export function TaskMaterials({ id, compact }: { id: string; compact?: boolean }) {
	const read = useRead(`materials:${id}`, (rpc) => rpc.call("materials.list", { id }), ["tasks", "inbox"]);
	return read.data ? <Materials materials={read.data.materials} compact={compact} /> : null;
}

// ---- the viewer ----------------------------------------------------------------------------------

export function MaterialSheet({ material, onClose }: { material: Material | null; onClose: () => void }) {
	const open = material !== null;
	const scope = usePortalScopeProps();
	const theme = usePortalTheme(open);
	const returnFocus = useRef<Element | null>(null);
	if (open && !returnFocus.current && typeof document !== "undefined") returnFocus.current = document.activeElement;
	return (
		<>
			<span ref={theme.marker} hidden />
			<Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
				<Dialog.Portal>
					<Dialog.Overlay {...scope} className={`${theme.className} obt-mat-scrim`} />
					<Dialog.Content
						{...scope}
						className={`${theme.className} obt-mat-sheet`}
						aria-describedby={undefined}
						onEscapeKeyDown={(event) => {
							event.preventDefault();
							event.stopPropagation();
							onClose();
						}}
						onCloseAutoFocus={(event) => {
							event.preventDefault();
							const back = returnFocus.current;
							returnFocus.current = null;
							if (back instanceof HTMLElement) back.focus({ preventScroll: true });
						}}
					>
						{material && (
							<>
								<header className="obt-mat-head">
									<div className="obt-mat-title">
										<Dialog.Title className="obt-mat-name">{material.name}</Dialog.Title>
										<span className="obt-mat-where">{whereText(material)}</span>
									</div>
									{material.open.is === "attachment" && <DownloadButton material={material} />}
									<Dialog.Close asChild>
										<Button variant="ghost" small aria-label="Close">
											<I name="X" size={16} />
										</Button>
									</Dialog.Close>
								</header>
								<div className="obt-mat-body">
									<Viewer material={material} />
								</div>
							</>
						)}
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
		</>
	);
}

function DownloadButton({ material }: { material: Material }) {
	if (material.open.is !== "attachment") return null;
	const url = attachmentUrl(pluginId(), material.open.on, material.open.attachmentId, true);
	return (
		<a
			className="obt-button obt-button-default obt-button-small obt-mat-download"
			href={url}
			download={material.name}
			onClick={(event) => {
				event.preventDefault();
				void saveFile({ fileName: material.name, url });
			}}
		>
			<I name="Download" size={12} /> Download
		</a>
	);
}

function Viewer({ material }: { material: Material }) {
	const open = material.open;
	if (open.is === "host") {
		if (!open.machine.hostId)
			return <Note>bb has no machine named {open.machine.name}, so it can't read this file.</Note>;
		return (
			<div className="obt-mat-preview">
				<FilePreview
					target={{ kind: "host", hostId: open.machine.hostId, path: open.path }}
					renderPreview={(file) => <HostPreview view={material.view} file={file} />}
				/>
			</div>
		);
	}
	if (open.is === "attachment") return <AttachmentView material={material} />;
	return null;
}

/** The Preview body bb asks for on Markdown, HTML and CSV; other types keep bb's own view. */
function HostPreview({ view, file }: { view: MaterialView; file: ExperimentalFilePreviewFile }) {
	if (view === "html")
		// A sandbox without scripts or same-origin: the page shows, nothing in it runs.
		return <iframe className="obt-mat-frame" title="Preview" sandbox="" src={file.url} />;
	if (view === "csv") return <CsvTable text={file.content} />;
	return (
		<div className="obt-mat-doc">
			<Markdown content={file.content} />
		</div>
	);
}

function AttachmentView({ material }: { material: Material }) {
	if (material.open.is !== "attachment") return null;
	const url = attachmentUrl(pluginId(), material.open.on, material.open.attachmentId);
	if (material.view === "image" && material.open.type !== "image/svg+xml")
		return (
			<div className="obt-mat-image">
				<img src={url} alt={material.name} />
			</div>
		);
	if (material.view === "markdown" || material.view === "text" || material.view === "csv")
		return <AttachmentText url={url} view={material.view} />;
	return (
		<Note>
			bb can't show this file here. Download it to open it on this device.
			<DownloadButton material={material} />
		</Note>
	);
}

const TEXT_CAP = 2 * 1024 * 1024;

function AttachmentText({ url, view }: { url: string; view: MaterialView }) {
	const [state, setState] = useState<{ text: string } | { error: string } | null>(null);
	useEffect(() => {
		const abort = new AbortController();
		setState(null);
		fetch(url, { signal: abort.signal, credentials: "same-origin" })
			.then(async (res) => {
				if (!res.ok) throw new Error(`The board answered ${res.status}.`);
				const text = await res.text();
				setState({ text: text.length > TEXT_CAP ? `${text.slice(0, TEXT_CAP)}\n\n…` : text });
			})
			.catch((error: unknown) => {
				if (!abort.signal.aborted)
					setState({ error: error instanceof Error ? error.message : "The file didn't load." });
			});
		return () => abort.abort();
	}, [url]);
	if (!state) return <Note>Loading…</Note>;
	if ("error" in state) return <Note>Couldn't load it: {state.error}</Note>;
	if (view === "csv") return <CsvTable text={state.text} />;
	if (view === "text") return <pre className="obt-mat-pre">{state.text}</pre>;
	return (
		<div className="obt-mat-doc">
			<Markdown content={state.text} />
		</div>
	);
}

/** A plain table for CSV and TSV, first row as the header. Quoted fields with commas read right. */
export function parseCsv(text: string, max = 500): string[][] {
	const sep = !text.includes(",") && text.includes("\t") ? "\t" : ",";
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	for (let i = 0; i < text.length && rows.length < max; i++) {
		const c = text[i]!;
		if (quoted) {
			if (c === '"' && text[i + 1] === '"') {
				cell += '"';
				i++;
			} else if (c === '"') quoted = false;
			else cell += c;
		} else if (c === '"' && !cell) quoted = true;
		else if (c === sep) {
			row.push(cell);
			cell = "";
		} else if (c === "\n" || c === "\r") {
			if (c === "\r" && text[i + 1] === "\n") i++;
			row.push(cell);
			rows.push(row);
			row = [];
			cell = "";
		} else cell += c;
	}
	if ((cell || row.length) && rows.length < max) rows.push([...row, cell]);
	return rows;
}

function CsvTable({ text }: { text: string }) {
	const [head, ...rows] = parseCsv(text);
	if (!head) return <Note>The file is empty.</Note>;
	return (
		<div className="obt-mat-table">
			<table>
				<thead>
					<tr>
						{head.map((cell, i) => (
							<th key={i}>{cell}</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, r) => (
						<tr key={r}>
							{row.map((cell, i) => (
								<td key={i}>{cell}</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function Note({ children }: { children: ReactNode }) {
	return <div className="obt-mat-note">{children}</div>;
}
