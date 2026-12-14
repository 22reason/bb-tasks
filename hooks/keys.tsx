// Keyboard-first: one listener on the page root, layers of handlers registered
// by what is on screen (the newest layer wins), `g x` sequences, and `?`.
// Keys never fire while the user types in a box; boxes handle esc and
// mod+enter themselves.
import {
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { keyName } from "../lib/card";

/** Return false to let the next layer have the key. */
export type KeyHandler = (event: KeyboardEvent) => void | boolean;
export type KeyMap = Partial<Record<string, KeyHandler>>;

class Layers {
	private next = 0;
	private layers: { id: number; map: { current: KeyMap } }[] = [];
	add(map: { current: KeyMap }) {
		const id = this.next++;
		this.layers.push({ id, map });
		return () => {
			this.layers = this.layers.filter((layer) => layer.id !== id);
		};
	}
	dispatch(name: string, event: KeyboardEvent): boolean {
		for (let i = this.layers.length - 1; i >= 0; i--) {
			const handler = this.layers[i]?.map.current[name];
			if (handler && handler(event) !== false) return true;
		}
		return false;
	}
}

const KeysContext = createContext<Layers | null>(null);

export function isTyping(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.matches(
			"input, textarea, select, [contenteditable=''], [contenteditable='true']",
		) ||
			target.isContentEditable)
	);
}

/** Registers a layer of keys while mounted and `enabled`. */
export function useKeys(map: KeyMap, enabled = true) {
	const layers = useContext(KeysContext);
	const ref = useRef(map);
	ref.current = map;
	useLayoutEffect(() => {
		if (!layers || !enabled) return;
		return layers.add(ref);
	}, [layers, enabled]);
}

export function KeyRoot({
	children,
	className,
	label,
	global,
	autoFocus = true,
}: {
	children: ReactNode;
	className?: string;
	label: string;
	/** The page's own global keys (g i, ?, …); the lowest layer. */
	global: KeyMap;
	autoFocus?: boolean;
}) {
	const layers = useMemo(() => new Layers(), []);
	const globalRef = useRef(global);
	globalRef.current = global;
	useLayoutEffect(() => layers.add(globalRef), [layers]);
	const root = useRef<HTMLDivElement>(null);
	const prefix = useRef<{ key: string; at: number } | null>(null);
	useEffect(() => {
		const active = document.activeElement;
		if (autoFocus && (!active || active === document.body))
			root.current?.focus({ preventScroll: true });
	}, [autoFocus]);
	// An answer or a click can remove the focused row or button; the browser then
	// drops focus to <body> and keys stop reaching this root. Take it back.
	const keepFocus = () => {
		requestAnimationFrame(() => {
			const active = document.activeElement;
			if (root.current?.isConnected && (!active || active === document.body))
				root.current.focus({ preventScroll: true });
		});
	};
	const onKeyDown = (react: ReactKeyboardEvent<HTMLDivElement>) => {
		const event = react.nativeEvent;
		if (event.defaultPrevented || event.isComposing) return;
		// React bubbles keys from portals (the ? overlay, dialogs) through here;
		// page keys must not act on what the dialog covers.
		if (
			!(event.target instanceof Node) ||
			!root.current?.contains(event.target)
		)
			return;
		if (isTyping(event.target)) return;
		let name = keyName(event);
		if (
			name === "Shift" ||
			name === "Meta" ||
			name === "Control" ||
			name === "Alt"
		)
			return;
		const now = Date.now();
		if (prefix.current && now - prefix.current.at < 1500) {
			name = `${prefix.current.key} ${name}`;
			prefix.current = null;
		} else if (name === "g") {
			prefix.current = { key: "g", at: now };
			event.preventDefault();
			return;
		}
		if (layers.dispatch(name, event)) {
			event.preventDefault();
			event.stopPropagation();
			keepFocus();
		}
	};
	return (
		<KeysContext.Provider value={layers}>
			<div
				ref={root}
				tabIndex={-1}
				className={className}
				aria-label={label}
				data-keyroot=""
				onKeyDown={onKeyDown}
				onClick={keepFocus}
			>
				{children}
			</div>
		</KeysContext.Provider>
	);
}

export function keyRootOf(from: Element | null): HTMLElement | null {
	return from?.closest<HTMLElement>("[data-keyroot]") ?? null;
}

/** j/k over a list: the index, clamped, and the keys that move it. */
export function useCursor(count: number, initial = 0) {
	const [index, setIndex] = useState(initial);
	const clamped = count === 0 ? -1 : Math.min(Math.max(index, 0), count - 1);
	return {
		index: clamped,
		set: setIndex,
		move: (by: number) =>
			setIndex(Math.min(Math.max(clamped + by, 0), Math.max(count - 1, 0))),
	};
}
