import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
	Markdown,
	UrlLink,
	experimental_copyToClipboard,
	useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import type {
	Actor,
	Live,
	ProjectRef,
	Reaction,
	TaskStatus,
} from "../../shared/model";
import { Icon } from "../ui/icon";
import { ICON_PATHS } from "./icons";
import {
	type GlyphKind,
	LIVE_TEXT,
	URL_OR_PATH,
	actorName,
	pathsAsCode,
	splitLabels,
	statusGlyph,
	statusLabel,
	trimTrailing,
} from "../../lib/format";
import { usePortalScopeProps } from "../../lib/portal-scope";

export const I = ({ name, size = 14 }: { name: string; size?: number }) => {
	const paths = ICON_PATHS[name];
	if (paths)
		return (
			<svg
				className="obt-icon"
				width={size}
				height={size}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth={1.75}
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden
				// Constant, trusted path data from ./icons.
				dangerouslySetInnerHTML={{ __html: paths }}
			/>
		);
	return (
		<Icon
			name={name}
			className="obt-icon"
			style={{ width: size, height: size }}
			aria-hidden
		/>
	);
};

export function Button({
	children,
	variant = "default",
	small = false,
	className = "",
	...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
	variant?: "default" | "primary" | "ghost" | "danger";
	small?: boolean;
}) {
	return (
		<button
			type="button"
			{...props}
			className={`obt-button obt-button-${variant} ${small ? "obt-button-small" : ""} ${className}`}
		>
			{children}
		</button>
	);
}

/** A key as the footer and the buttons show it. */
export function Kbd({ k }: { k: string }) {
	const shown = k
		.replace(/^shift\+([a-z])$/, (_, letter: string) => letter.toUpperCase())
		.replace("mod+enter", "⌘↵")
		.replace("enter", "↵")
		.replace("esc", "Esc")
		.replace("backspace", "⌫");
	return <kbd className="obt-kbd">{shown}</kbd>;
}

export function Glyph({ kind, size = 14 }: { kind: GlyphKind; size?: number }) {
	let drawing: ReactNode;
	switch (kind) {
		case "working":
			drawing = (
				<>
					<circle
						cx="8"
						cy="8"
						r="6"
						stroke="var(--obt-line)"
						strokeWidth="2"
					/>
					<path
						d="M8 2a6 6 0 0 1 6 6"
						stroke="var(--obt-work)"
						strokeWidth="2"
						strokeLinecap="round"
					/>
				</>
			);
			break;
		case "needs":
			drawing = (
				<>
					<circle cx="8" cy="8" r="7" fill="var(--obt-mark)" />
					<circle cx="8" cy="8" r="2.4" fill="var(--obt-mark-ink)" />
				</>
			);
			break;
		case "held":
			drawing = (
				<>
					<circle
						cx="8"
						cy="8"
						r="6.2"
						stroke="var(--obt-warn)"
						strokeWidth="1.6"
					/>
					<path
						d="M6.3 5.6v4.8M9.7 5.6v4.8"
						stroke="var(--obt-warn)"
						strokeWidth="1.6"
						strokeLinecap="round"
					/>
				</>
			);
			break;
		case "stuck":
			drawing = (
				<>
					<circle cx="8" cy="8" r="7" fill="var(--obt-bad)" />
					<path
						d="M8 4.6v4.2"
						stroke="#fff"
						strokeWidth="1.7"
						strokeLinecap="round"
					/>
					<circle cx="8" cy="11.3" r=".95" fill="#fff" />
				</>
			);
			break;
		case "failed":
			drawing = (
				<>
					<circle cx="8" cy="8" r="7" fill="var(--obt-bad)" />
					<path
						d="m5.5 5.5 5 5m0-5-5 5"
						stroke="#fff"
						strokeWidth="1.7"
						strokeLinecap="round"
					/>
				</>
			);
			break;
		case "queued":
			drawing = (
				<circle
					cx="8"
					cy="8"
					r="6"
					stroke="var(--obt-text3)"
					strokeWidth="1.6"
					strokeDasharray="2.4 2.2"
				/>
			);
			break;
		case "cancelled":
			drawing = (
				<>
					<circle
						cx="8"
						cy="8"
						r="6"
						stroke="var(--obt-text3)"
						strokeWidth="1.6"
					/>
					<path
						d="M5.5 8h5"
						stroke="var(--obt-text3)"
						strokeWidth="1.6"
						strokeLinecap="round"
					/>
				</>
			);
			break;
		case "done":
		case "ok":
			drawing = (
				<>
					<circle
						cx="8"
						cy="8"
						r="7"
						fill={kind === "ok" ? "var(--obt-ok)" : "var(--obt-text3)"}
					/>
					<path
						d="m5 8.2 2 2 4-4.4"
						stroke="var(--obt-surface)"
						strokeWidth="1.7"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
			break;
		case "idle":
			drawing = (
				<circle
					cx="8"
					cy="8"
					r="5.5"
					stroke="var(--obt-text3)"
					strokeWidth="1.6"
				/>
			);
			break;
		case "off":
			drawing = (
				<>
					<circle
						cx="8"
						cy="8"
						r="6"
						stroke="var(--obt-text3)"
						strokeWidth="1.6"
					/>
					<path d="M4 12 12 4" stroke="var(--obt-text3)" strokeWidth="1.6" />
				</>
			);
			break;
	}
	return (
		<svg
			className={`obt-glyph ${kind === "working" ? "obt-spinning" : ""}`}
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			aria-hidden="true"
			data-glyph={kind}
		>
			{drawing}
		</svg>
	);
}

export function StatusChip({ status }: { status: TaskStatus }) {
	const bad = status.is === "failed" || status.is === "waiting_on_dismissed";
	return (
		<span
			className={`obt-state ${status.is === "waiting_on_you" ? "obt-state-needs" : ""} ${bad ? "obt-bad" : ""}`}
			data-status={status.is}
		>
			<Glyph kind={statusGlyph(status.is)} />
			<span>{statusLabel(status)}</span>
		</span>
	);
}

export function ProjectSquare({
	color,
	name,
}: {
	color: string | null;
	name?: string | null;
}) {
	return (
		<span
			className="obt-project-square"
			style={{ backgroundColor: color ?? "var(--obt-text3)" }}
			title={name ?? undefined}
			aria-hidden="true"
		/>
	);
}

export function ProjectChip({
	project,
	label,
}: {
	project: ProjectRef | null;
	label?: string;
}) {
	return (
		<span className="obt-project-chip">
			<ProjectSquare color={project?.color ?? null} name={project?.name} />
			<span className="obt-mono">{label ?? project?.prefix ?? "Main"}</span>
		</span>
	);
}

export function ActorName({ actor }: { actor: Actor | null }) {
	return (
		<span
			className={`obt-actor ${actor?.is === "user" ? "obt-actor-you" : ""}`}
		>
			{actorName(actor)}
		</span>
	);
}

export function Loading({ text }: { text: string }) {
	return (
		<div className="obt-loading" role="status">
			<Glyph kind="working" />
			<span>{text}</span>
		</div>
	);
}

export function ErrorNotice({
	error,
	retry,
	title = "Couldn't load this",
}: {
	error: string;
	retry?: () => void;
	title?: string;
}) {
	return (
		<div className="obt-error" role="alert">
			<div className="obt-row">
				<Glyph kind="stuck" />
				<strong>{title}</strong>
			</div>
			<p>{error}</p>
			{retry && (
				<Button small onClick={retry}>
					<I name="RefreshCw" />
					Try again
				</Button>
			)}
		</div>
	);
}

export function Empty({
	title,
	children,
}: {
	title: string;
	children?: ReactNode;
}) {
	return (
		<div className="obt-empty">
			<Glyph kind="idle" size={24} />
			<h2>{title}</h2>
			{children && <div className="obt-muted">{children}</div>}
		</div>
	);
}

/** Shows only when the server's link to OB isn't live. */
export function LiveBanner({ live }: { live: Live | null }) {
	const navigate = useBbNavigate();
	if (!live || live === "live") return null;
	return (
		<div className={`obt-live obt-live-${live}`} role="status" data-live={live}>
			<Glyph
				kind={
					live === "catching_up"
						? "working"
						: live === "unconfigured"
							? "idle"
							: "stuck"
				}
				size={12}
			/>
			<span>{LIVE_TEXT[live]}</span>
			{live === "unconfigured" && (
				<Button
					small
					variant="ghost"
					onClick={() => navigate.toPluginPanel("tasks", { subPath: "setup" })}
				>
					Open Setup
				</Button>
			)}
		</div>
	);
}

export async function copy(text: string): Promise<boolean> {
	try {
		return await experimental_copyToClipboard({ text });
	} catch {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			return false;
		}
	}
}

export function CopyButton({ value, label }: { value: string; label: string }) {
	const [copied, setCopied] = useState<boolean | null>(null);
	useEffect(() => {
		if (copied === null) return;
		const timer = setTimeout(() => setCopied(null), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<span className="obt-copy">
			<Button
				small
				variant="ghost"
				aria-label={`Copy ${label}`}
				title={`Copy ${label}`}
				onClick={async (event) => {
					event.stopPropagation();
					setCopied(await copy(value));
				}}
			>
				<I name={copied ? "Check" : "Copy"} size={12} />
			</Button>
			<span className="obt-small obt-muted" role="status">
				{copied === null ? "" : copied ? "Copied" : "Couldn't copy"}
			</span>
		</span>
	);
}

/**
 * URLs become links and paths become code, the rest stays text. Inside a
 * button, `links={false}` keeps URLs as wrapping text: a link can't nest there.
 */
export function LinkedText({
	text,
	links = true,
}: {
	text: string;
	links?: boolean;
}) {
	const parts: ReactNode[] = [];
	let end = 0;
	for (const match of text.matchAll(URL_OR_PATH)) {
		const link = trimTrailing(match[0]);
		const index = match.index ?? 0;
		parts.push(text.slice(end, index));
		parts.push(
			!/^https?:/i.test(link) ? (
				<code key={index} className="obt-mono obt-path">
					{link}
				</code>
			) : links ? (
				<UrlLink key={index} className="obt-prose-link" href={link}>
					{link}
				</UrlLink>
			) : (
				<span key={index} className="obt-break">
					{link}
				</span>
			),
		);
		end = index + link.length;
	}
	parts.push(text.slice(end));
	return <>{parts}</>;
}

/** bb's Markdown, with bare paths shown as code and long words wrapping. */
export function Prose({ content }: { content: string }) {
	return <Markdown className="obt-md" content={pathsAsCode(content)} />;
}

export function Reactions({
	reactions,
	onToggle,
}: {
	reactions: Reaction[];
	onToggle?: (emoji: string, on: boolean) => void;
}) {
	if (!reactions.length) return null;
	return (
		<span className="obt-reactions">
			{reactions.map((reaction) => (
				<button
					key={reaction.emoji}
					type="button"
					className={`obt-reaction ${reaction.mine ? "obt-reaction-mine" : ""}`}
					aria-pressed={reaction.mine}
					aria-label={`${reaction.emoji} ${reaction.count}${reaction.mine ? ", yours" : ""}`}
					disabled={!onToggle}
					onClick={() => onToggle?.(reaction.emoji, !reaction.mine)}
				>
					<span>{reaction.emoji}</span>
					<span className="obt-mono">{reaction.count}</span>
				</button>
			))}
		</span>
	);
}

export function LabelChips({ labels }: { labels: [string, string][] }) {
	return (
		<span className="obt-labels">
			{labels.map(([key, value]) => (
				<span
					className="obt-label-chip obt-mono"
					key={key}
					title={`${key}=${value}`}
				>
					{key}
					{value ? <span className="obt-muted">={value}</span> : null}
				</span>
			))}
		</span>
	);
}

/** A collapsed "Details" for what only someone debugging the board needs. */
export function Disclosure({
	label = "Details",
	children,
}: {
	label?: string;
	children: ReactNode;
}) {
	return (
		<details className="obt-disclosure">
			<summary className="obt-small obt-muted">{label}</summary>
			<div className="obt-disclosure-body">{children}</div>
		</details>
	);
}

/**
 * Labels a person set, as key=value chips the way `vb` shows them. OB and
 * plugin plumbing (board.*, thread.*, mig.*, bb.* and the like) stays out of
 * sight, or under a collapsed Details with `details`.
 */
export function Labels({
	labels,
	hide = [],
	details = false,
}: {
	labels: Record<string, string>;
	hide?: string[];
	details?: boolean;
}) {
	const { shown, internal } = splitLabels(labels, hide);
	const more = details && internal.length > 0;
	if (!shown.length && !more) return null;
	return (
		<>
			{shown.length > 0 && <LabelChips labels={shown} />}
			{more && (
				<Disclosure>
					<LabelChips labels={internal} />
				</Disclosure>
			)}
		</>
	);
}

export function usePortalTheme(open: boolean) {
	const marker = useRef<HTMLSpanElement>(null);
	const [className, setClassName] = useState("obt-root");
	useLayoutEffect(() => {
		const update = () =>
			setClassName(
				`obt-root ${marker.current?.closest(".dark") ? "dark" : ""}`,
			);
		update();
		if (!open) return;
		const observer = new MutationObserver(update);
		for (
			let node = marker.current?.parentElement;
			node;
			node = node.parentElement
		)
			observer.observe(node, { attributes: true, attributeFilter: ["class"] });
		return () => observer.disconnect();
	}, [open]);
	return { marker, className };
}

export function Modal({
	open,
	onOpenChange,
	title,
	description,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description?: string;
	children: ReactNode;
}) {
	const scope = usePortalScopeProps();
	const theme = usePortalTheme(open);
	const returnFocus = useRef<Element | null>(null);
	if (open && !returnFocus.current && typeof document !== "undefined")
		returnFocus.current = document.activeElement;
	return (
		<>
			<span ref={theme.marker} hidden />
			<Dialog.Root open={open} onOpenChange={onOpenChange}>
				<Dialog.Portal>
					<Dialog.Overlay
						{...scope}
						className={`${theme.className} obt-scrim`}
					/>
					<Dialog.Content
						{...scope}
						className={`${theme.className} obt-modal`}
						onEscapeKeyDown={(event) => {
							event.preventDefault();
							event.stopPropagation();
							onOpenChange(false);
						}}
						onCloseAutoFocus={(event) => {
							event.preventDefault();
							const back = returnFocus.current;
							returnFocus.current = null;
							if (back instanceof HTMLElement)
								back.focus({ preventScroll: true });
						}}
					>
						<div className="obt-modal-heading">
							<Dialog.Title className="obt-h2">{title}</Dialog.Title>
							<Dialog.Description
								className={description ? "obt-muted" : "obt-sr-only"}
							>
								{description ?? title}
							</Dialog.Description>
						</div>
						{children}
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
		</>
	);
}
