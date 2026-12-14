// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { clampWidth, useResizableWidth } from "./use-resizable-width";

const KEY = "board-tasks:test-width";

// Node 25 and later define their own localStorage global, undefined without
// --localstorage-file, and it hides jsdom's. Use an in-memory Storage then.
if (typeof globalThis.localStorage?.getItem !== "function") {
	const data = new Map<string, string>();
	const storage: Storage = {
		getItem: (key) => data.get(key) ?? null,
		setItem: (key, value) => void data.set(key, String(value)),
		removeItem: (key) => void data.delete(key),
		clear: () => data.clear(),
		key: (index) => [...data.keys()][index] ?? null,
		get length() {
			return data.size;
		},
	};
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
}

afterEach(() => localStorage.clear());

describe("resizable width", () => {
	it("clamps to the bounds, and min wins when the bounds cross", () => {
		expect(clampWidth(100, 320, 600)).toBe(320);
		expect(clampWidth(900, 320, 600)).toBe(600);
		expect(clampWidth(450.4, 320, 600)).toBe(450);
		expect(clampWidth(500, 320, 200)).toBe(320);
	});

	it("starts with no width, then remembers the one the user set", () => {
		const first = renderHook(() => useResizableWidth(KEY, 320, 600));
		expect(first.result.current.width).toBeNull();
		act(() => first.result.current.set(480));
		expect(first.result.current.width).toBe(480);
		expect(localStorage.getItem(KEY)).toBe("480");
		first.unmount();
		const again = renderHook(() => useResizableWidth(KEY, 320, 600));
		expect(again.result.current.width).toBe(480);
	});

	it("clamps what it stores and what it reads back", () => {
		const { result, rerender } = renderHook(
			({ max }) => useResizableWidth(KEY, 320, max),
			{ initialProps: { max: 600 } },
		);
		act(() => result.current.set(2000));
		expect(result.current.width).toBe(600);
		expect(localStorage.getItem(KEY)).toBe("600");
		// A narrower window lowers the max; the stored width follows it.
		rerender({ max: 500 });
		expect(result.current.width).toBe(500);
		localStorage.setItem(KEY, "90");
		const small = renderHook(() => useResizableWidth(KEY, 320, 600));
		expect(small.result.current.width).toBe(320);
	});

	it("writes a drag once, when it ends", () => {
		const { result } = renderHook(() => useResizableWidth(KEY, 320, 600));
		act(() => result.current.set(400, false));
		act(() => result.current.set(420, false));
		expect(result.current.width).toBe(420);
		expect(localStorage.getItem(KEY)).toBeNull();
		act(() => result.current.save());
		expect(localStorage.getItem(KEY)).toBe("420");
	});

	it("saves the last width set, even before React renders it", () => {
		const { result } = renderHook(() => useResizableWidth(KEY, 320, 600));
		const { set, save } = result.current;
		// Both from the same render's closures, as a pointerup right after a move.
		act(() => {
			set(510, false);
			save();
		});
		expect(localStorage.getItem(KEY)).toBe("510");
	});

	it("reset forgets the width", () => {
		localStorage.setItem(KEY, "500");
		const { result } = renderHook(() => useResizableWidth(KEY, 320, 600));
		expect(result.current.width).toBe(500);
		act(() => result.current.reset());
		expect(result.current.width).toBeNull();
		expect(localStorage.getItem(KEY)).toBeNull();
	});

	it("ignores junk in storage", () => {
		localStorage.setItem(KEY, "wide");
		const { result } = renderHook(() => useResizableWidth(KEY, 320, 600));
		expect(result.current.width).toBeNull();
	});
});
