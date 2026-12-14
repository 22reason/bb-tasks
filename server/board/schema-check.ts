// A checker for the JSON Schema subset Board blocks use (type, properties, required,
// additionalProperties, items, minItems, maxItems, minLength, maxLength, minimum, maximum,
// enum, const, anyOf, allOf, oneOf, not) plus `pattern`, which OB's /_ob/schemas runs with RE2.
// The migration uses it to decide bb.ask@1 or bb.legacy-ask@1; the golden test uses it to
// hold bb.ask@1 against shared/steps.ts. OB itself checks every write; this never replaces it.

import { RE2JS } from "re2js";

const cache = new Map<string, RE2JS>();

/** RE2, as OB runs `pattern`: linear time, no lookarounds, a match anywhere in the string. */
export function compile(pattern: string): { test(value: string): boolean } {
	let re = cache.get(pattern);
	if (!re) {
		re = RE2JS.compile(pattern);
		cache.set(pattern, re);
	}
	const r = re;
	return { test: (value) => r.matcher(value).find() };
}

type S = Record<string, unknown>;

/** null when the value fits, else the first problem with its path ("steps[0].do: ..."). */
export function check(schema: S, value: unknown, path = ""): string | null {
	const at = path || "it";
	const type = schema.type as string | undefined;
	if (type) {
		const t = Array.isArray(value)
			? "array"
			: value === null
				? "null"
				: Number.isInteger(value)
					? "integer"
					: typeof value;
		if (!(t === type || (type === "number" && t === "integer"))) return `${at}: must be ${type}`;
	}
	if (Array.isArray(schema.enum) && !schema.enum.includes(value as never))
		return `${at}: must be one of ${schema.enum.join(", ")}`;
	if ("const" in schema && schema.const !== value) return `${at}: must be ${JSON.stringify(schema.const)}`;
	if (typeof value === "string") {
		if (typeof schema.minLength === "number" && value.length < schema.minLength)
			return `${at}: at least ${schema.minLength} characters`;
		if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
			return `${at}: at most ${schema.maxLength} characters`;
		if (typeof schema.pattern === "string" && !compile(schema.pattern).test(value))
			return `${at}: doesn't match its pattern`;
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) return `${at}: at least ${schema.minimum}`;
		if (typeof schema.maximum === "number" && value > schema.maximum) return `${at}: at most ${schema.maximum}`;
	}
	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems)
			return `${at}: at least ${schema.minItems} items`;
		if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
			return `${at}: at most ${schema.maxItems} items`;
		if (schema.items)
			for (let i = 0; i < value.length; i++) {
				const p = check(schema.items as S, value[i], `${path}[${i}]`);
				if (p) return p;
			}
	}
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const v = value as Record<string, unknown>;
		const props = (schema.properties ?? {}) as Record<string, S>;
		for (const r of (schema.required as string[] | undefined) ?? [])
			if (!(r in v)) return `${path ? `${path}.` : ""}${r}: required`;
		for (const [k, x] of Object.entries(v)) {
			const sub = path ? `${path}.${k}` : k;
			if (props[k]) {
				const p = check(props[k]!, x, sub);
				if (p) return p;
			} else if (schema.additionalProperties === false) return `${sub}: not allowed`;
		}
	}
	if (Array.isArray(schema.allOf))
		for (const s of schema.allOf as S[]) {
			const p = check(s, value, path);
			if (p) return p;
		}
	if (Array.isArray(schema.anyOf) && !(schema.anyOf as S[]).some((s) => check(s, value, path) === null))
		return `${at}: ${typeof schema.description === "string" ? schema.description : "matches none of its forms"}`;
	if (Array.isArray(schema.oneOf) && (schema.oneOf as S[]).filter((s) => check(s, value, path) === null).length !== 1)
		return `${at}: must match exactly one form`;
	if (schema.not && check(schema.not as S, value, path) === null) return `${at}: matches what it must not`;
	return null;
}
