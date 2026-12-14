import { useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { ThreadChat, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { PLUGIN_ID } from "../shared/contract";
import type { Config } from "../shared/model";
import { paths } from "../lib/route";
import { useContainerWidth } from "../hooks/use-container-width";
import { useResizableWidth } from "../hooks/use-resizable-width";
import { Button, Empty, I } from "../components/tasks/parts";
import { InboxPage } from "./inbox";

export const INBOX_WIDTH_KEY = `${PLUGIN_ID}:home-inbox-width`;
/** Narrower and the inbox cards stop reading well. */
export const INBOX_MIN = 320;
/** The chat keeps at least this much beside the inbox. */
export const CHAT_MIN = 420;
const STEP = 16;

/** The inbox column's width: dragged, nudged with arrow keys, reset on double-click. */
function useInboxWidth(container: number) {
	const max = Math.max(INBOX_MIN, container - CHAT_MIN);
	const fallback = Math.round(Math.min(520, container * 0.45));
	const stored = useResizableWidth(INBOX_WIDTH_KEY, INBOX_MIN, max);
	const width = stored.width ?? Math.min(Math.max(fallback, INBOX_MIN), max);
	const drag = useRef<{ x: number; width: number; moved: boolean } | null>(
		null,
	);
	const [dragging, setDragging] = useState(false);
	const handle = {
		role: "separator",
		"aria-orientation": "vertical",
		"aria-label": "Resize the inbox",
		"aria-valuenow": width,
		"aria-valuemin": INBOX_MIN,
		"aria-valuemax": max,
		tabIndex: 0,
		className: "obt-home-handle",
		"data-dragging": dragging || undefined,
		onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			event.preventDefault();
			event.currentTarget.setPointerCapture?.(event.pointerId);
			// Focus too: a click on the handle is how a mouse user reaches its keys.
			event.currentTarget.focus();
			drag.current = { x: event.clientX, width, moved: false };
			setDragging(true);
		},
		onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
			const start = drag.current;
			// The handle sits on the inbox's left edge: dragging left widens it.
			if (!start || event.clientX === start.x) return;
			start.moved = true;
			stored.set(start.width + start.x - event.clientX, false);
		},
		onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
			const start = drag.current;
			if (!start) return;
			drag.current = null;
			setDragging(false);
			// A click without a move saves nothing, so the default keeps
			// following the window until the user actually drags.
			if (!start.moved && event.clientX === start.x) return;
			// The width at release, from the release itself: the last move may
			// not have rendered yet.
			stored.set(start.width + start.x - event.clientX);
		},
		onPointerCancel: () => {
			const start = drag.current;
			drag.current = null;
			setDragging(false);
			if (start?.moved) stored.save();
		},
		onDoubleClick: () => stored.reset(),
		onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
			const step = event.shiftKey ? STEP * 4 : STEP;
			const next =
				event.key === "ArrowLeft"
					? width + step
					: event.key === "ArrowRight"
						? width - step
						: event.key === "Home"
							? INBOX_MIN
							: event.key === "End"
								? max
								: null;
			if (next === null) return;
			// Handled here, so the page's own keys (j, k, arrows) don't also run.
			event.preventDefault();
			stored.set(next);
		},
	} as const;
	return { width, handle, dragging };
}

/** Main's chat next to the Inbox: wide shows both, narrow switches. */
export function HomePage({ config }: { config: Config }) {
	const navigate = useBbNavigate();
	const { ref, width } = useContainerWidth();
	const wide = width === 0 || width >= 1000;
	const [tab, setTab] = useState<"main" | "inbox">("inbox");
	const inbox = useInboxWidth(width);
	// Until the frame is measured the stylesheet's default width holds.
	const sized = wide && width > 0;
	return (
		<div
			className={`obt-home ${wide ? "obt-home-wide" : "obt-home-narrow"} ${inbox.dragging ? "obt-home-resizing" : ""}`}
			ref={ref}
			data-home-layout={wide ? "wide" : "narrow"}
		>
			{!wide && (
				<div className="obt-segment" role="group" aria-label="Home view">
					<button
						type="button"
						aria-pressed={tab === "main"}
						onClick={() => setTab("main")}
					>
						Main
					</button>
					<button
						type="button"
						aria-pressed={tab === "inbox"}
						onClick={() => setTab("inbox")}
					>
						Inbox
					</button>
				</div>
			)}
			<div className="obt-home-columns">
				{(wide || tab === "main") && (
					<section className="obt-home-main" aria-label="Main chat">
						{config.main ? (
							<>
								<header className="obt-home-main-header">
									<strong>Main</strong>
									<span className="obt-mono obt-muted obt-truncate">
										{config.mainModel?.model}
									</span>
									<span className="obt-grow" />
									<Button
										small
										variant="ghost"
										onClick={() =>
											config.main && navigate.toThread(config.main)
										}
									>
										Open thread <I name="ExternalLink" size={12} />
									</Button>
								</header>
								<div className="obt-home-chat">
									<ThreadChat
										key={config.main}
										threadId={config.main}
										variant="full"
										layout="contained"
									/>
								</div>
							</>
						) : (
							<Empty title="Choose Main">
								<p>Pick the thread that coordinates your projects.</p>
								<Button
									onClick={() =>
										navigate.toPluginPanel("tasks", { subPath: paths.setup() })
									}
								>
									Open Setup
								</Button>
							</Empty>
						)}
					</section>
				)}
				{sized && <div {...inbox.handle} />}
				{(wide || tab === "inbox") && (
					<section
						className="obt-home-inbox"
						aria-label="Home inbox"
						style={sized ? { flexBasis: inbox.width } : undefined}
					>
						<InboxPage view="waiting" compact />
					</section>
				)}
			</div>
		</div>
	);
}
