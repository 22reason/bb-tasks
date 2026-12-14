import { useCallback, useRef, useState } from "react";

export const clampWidth = (width: number, min: number, max: number) =>
	Math.round(Math.min(Math.max(width, min), Math.max(min, max)));

function readWidth(key: string): number | null {
	try {
		const stored = Number(localStorage.getItem(key));
		return stored > 0 && Number.isFinite(stored) ? stored : null;
	} catch {
		return null;
	}
}

function writeWidth(key: string, width: number | null) {
	try {
		if (width === null) localStorage.removeItem(key);
		else localStorage.setItem(key, String(width));
	} catch {
		// Private mode or a full quota: the width lasts until the page reloads.
	}
}

/**
 * A pane width the user drags, kept per device in localStorage under `key`.
 * `width` is null until the user picks one; callers show their default then.
 * `set` clamps to [min, max]; `save` stores the last width `set` was given
 * (call it when a drag ends, not on every move); `reset` forgets it. `save`
 * reads a ref, not render state, so it sees a move React hasn't rendered yet.
 */
export function useResizableWidth(key: string, min: number, max: number) {
	const [stored, setStored] = useState<number | null>(() => readWidth(key));
	const latest = useRef(stored);
	const width = stored === null ? null : clampWidth(stored, min, max);
	const set = useCallback(
		(next: number, persist = true) => {
			const clamped = clampWidth(next, min, max);
			latest.current = clamped;
			setStored(clamped);
			if (persist) writeWidth(key, clamped);
		},
		[key, min, max],
	);
	const save = useCallback(() => {
		if (latest.current !== null) writeWidth(key, latest.current);
	}, [key]);
	const reset = useCallback(() => {
		latest.current = null;
		setStored(null);
		writeWidth(key, null);
	}, [key]);
	return { width, set, save, reset };
}
