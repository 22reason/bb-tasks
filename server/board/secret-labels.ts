// bb's secret form for a secret item, as labels on the item root. The plugin writes them as
// ob:bot:bb-tasks+bb. Metadata only: the state, the thread, bb's request id, times, the
// destination path, the machine and the variable names. There is no field a value could go in.

import { SECRET_FORM_STATES, type SecretForm, type SecretFormState } from "../../shared/model";

export const SECRET_LABEL = {
	state: "secret.state",
	via: "secret.via",
	thread: "secret.thread",
	request: "secret.request",
	at: "secret.at",
	expires: "secret.expires",
	reason: "secret.reason",
	path: "secret.path",
	machine: "secret.machine",
	names: "secret.names",
	chained: "secret.chained",
} as const;

/**
 * Set by the filer, never by the plugin: `yes` lets the Inbox input replace names the env file
 * sets already. It isn't in SECRET_LABEL, so secretFormLabels never sets or clears it.
 */
export const SECRET_OVERWRITE_LABEL = "secret.overwrite";
export const overwriteAllowed = (labels: Record<string, string>) => labels[SECRET_OVERWRITE_LABEL] === "yes";

const KEYS = Object.values(SECRET_LABEL);
/** OB caps a label value at 256 characters. */
const MAX = 256;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (v: string | undefined) => {
	const n = v ? Date.parse(v) : Number.NaN;
	return Number.isFinite(n) ? n : null;
};
const clamp = (v: string) => (v.length <= MAX ? v : `${v.slice(0, MAX - 1)}…`);

export function decodeSecretForm(labels: Record<string, string>): Omit<SecretForm, "threadTitle"> | null {
	const state = labels[SECRET_LABEL.state] as SecretFormState | undefined;
	const thread = labels[SECRET_LABEL.thread];
	if (!state || !SECRET_FORM_STATES.includes(state) || !thread) return null;
	return {
		state,
		via: labels[SECRET_LABEL.via] === "inbox" ? "inbox" : "thread",
		thread,
		request: labels[SECRET_LABEL.request] || null,
		chained: labels[SECRET_LABEL.chained] === "1",
		at: ms(labels[SECRET_LABEL.at]) ?? 0,
		expiresAt: ms(labels[SECRET_LABEL.expires]),
		reason: labels[SECRET_LABEL.reason] || null,
		path: labels[SECRET_LABEL.path] || null,
		machine: labels[SECRET_LABEL.machine] || null,
		names: (labels[SECRET_LABEL.names] ?? "").split(",").filter((n) => NAME.test(n)),
	};
}

/**
 * The label write for a form: every key set or unset, so an older state's fields never linger.
 * Names that aren't env var names are dropped, which also keeps anything else out of the label.
 */
export function secretFormLabels(form: Omit<SecretForm, "threadTitle">): {
	set: Record<string, string>;
	unset: string[];
} {
	const values: Record<string, string | null> = {
		[SECRET_LABEL.state]: form.state,
		[SECRET_LABEL.via]: form.via,
		[SECRET_LABEL.thread]: form.thread,
		[SECRET_LABEL.request]: form.request,
		[SECRET_LABEL.at]: iso(form.at),
		[SECRET_LABEL.expires]: form.expiresAt === null ? null : iso(form.expiresAt),
		[SECRET_LABEL.reason]: form.reason,
		[SECRET_LABEL.path]: form.path,
		[SECRET_LABEL.machine]: form.machine,
		[SECRET_LABEL.names]: form.names.filter((n) => NAME.test(n)).join(",") || null,
		[SECRET_LABEL.chained]: form.chained ? "1" : null,
	};
	const set: Record<string, string> = {};
	const unset: string[] = [];
	for (const key of KEYS) {
		const v = values[key];
		if (v) set[key] = clamp(v);
		else unset.push(key);
	}
	return { set, unset };
}
