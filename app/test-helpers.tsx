// Mount helpers shared by the component and performance tests.
import { act, fireEvent } from "@testing-library/react";
import type { ComponentType } from "react";
import { VirtuosoMockContext } from "react-virtuoso";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import type { RpcContract } from "../shared/contract";
import type { makeBoard } from "./test-fixtures";

export const app = await loadPluginApp(() => import("../app"));
const panel = app.navPanels[0];
if (!panel) throw new Error("The Tasks panel wasn't registered");
export const Panel = panel.component as ComponentType<{ subPath: string }>;

/** jsdom has no ResizeObserver; Virtuoso and the width hook only need it to exist. */
export class NoopResizeObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
}

export const ITEM_HEIGHT = 44;

/** The panel at `subPath`, with Virtuoso told the viewport and row sizes jsdom can't measure. */
export function mountPanel(
	board: ReturnType<typeof makeBoard>,
	subPath: string,
	options: Omit<RenderSlotOptions<RpcContract>, "rpc"> & {
		viewportHeight?: number;
	} = {},
) {
	const { viewportHeight = 800, ...rest } = options;
	const Wrapped = ({ subPath }: { subPath: string }) => (
		<VirtuosoMockContext.Provider
			value={{ viewportHeight, itemHeight: ITEM_HEIGHT }}
		>
			<Panel subPath={subPath} />
		</VirtuosoMockContext.Provider>
	);
	return renderSlot(
		{ component: Wrapped },
		{ subPath },
		{ rpc: board.handlers, pluginId: "board-tasks", ...rest },
	);
}

/** Presses a key the way a user does: on whatever has focus inside the page, else the page root. */
export function press(
	container: HTMLElement,
	key: string,
	init: KeyboardEventInit = {},
) {
	const root = container.querySelector<HTMLElement>("[data-keyroot]");
	const active = document.activeElement;
	const target =
		active instanceof HTMLElement && root?.contains(active)
			? active
			: (root ?? container);
	const shifted = /^[A-Z]$/.test(key) || init.shiftKey;
	act(() => {
		fireEvent.keyDown(target, { key, shiftKey: !!shifted, ...init });
	});
}

export function pressAll(container: HTMLElement, keys: string) {
	for (const key of keys.split(" ")) press(container, key);
}

export const callsOf = (
	calls: readonly { method: string; input: unknown }[],
	method: string,
) =>
	calls
		.filter((call) => call.method === method)
		.map((call) => call.input as Record<string, unknown>);
