// bb Tasks' masked input for a secret item, inside its Inbox card (docs/secret-input.md).
//
// Mounting it opens a session on the server (inbox.openSecretInput): the 10 minutes start there.
// The nonce and the values live in this component's state and nowhere else: not in the card's
// state, the URL, router state, storage or a signal. Save sends them once; Save, Cancel, expiry
// and unmount clear them, and an unsaved session is cancelled on unmount.
import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useId, useRef, useState } from "react";
import type { RpcContract } from "../../shared/contract";
import type { Item, SecretInputSession } from "../../shared/model";
import { invalidate } from "../../hooks/data";
import { encodeProblem, encodeProblemText } from "../../shared/dotenv-encode";
import { errorText } from "../../lib/format";
import { clock } from "../../lib/clock";
import { Button, I } from "./parts";
import { timeLeft } from "./secret-form";
import "./secret-form.css";

type Phase = "opening" | "open" | "saving" | "closed";

/** Seconds tick while the input is open. */
function useNow(active: boolean) {
	const [now, setNow] = useState(() => clock.now());
	useEffect(() => {
		if (!active) return;
		setNow(clock.now());
		const timer = window.setInterval(() => setNow(clock.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	return now;
}

export function SecretInput({
	item,
	onClose,
	onSaved,
}: {
	item: Item;
	/** The card closes the input and shows the notice. */
	onClose: (notice: string | null) => void;
	/** Saved: the item is answered and leaves the Inbox; the page says where the values went. */
	onSaved: (notice: string) => void;
}) {
	const rpc = useRpc<RpcContract>();
	const formId = useId();
	const [attempt, setAttempt] = useState(0);
	const [phase, setPhase] = useState<Phase>("opening");
	const [session, setSession] = useState<SecretInputSession | null>(null);
	/** On this device's clock. */
	const [deadline, setDeadline] = useState<number | null>(null);
	const [values, setValues] = useState<Record<string, string>>({});
	const [problem, setProblem] = useState<string | null>(null);
	/** The open session, for the unmount cleanup. Cleared once Save or Cancel used it. */
	const live = useRef<SecretInputSession | null>(null);
	const root = useRef<HTMLFormElement>(null);
	const first = useRef<HTMLInputElement>(null);
	const now = useNow(phase === "open");
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const onSavedRef = useRef(onSaved);
	onSavedRef.current = onSaved;
	const closed = useRef(false);
	/** Closes the box once. An unmount without Save or Cancel (the list scrolled it away) closes it quietly. */
	const close = useRef((notice: string | null) => {
		if (closed.current) return;
		closed.current = true;
		onCloseRef.current(notice);
	});
	useEffect(() => () => close.current(null), []);

	useEffect(() => {
		let mounted = true;
		setPhase("opening");
		setProblem(null);
		rpc
			.call("inbox.openSecretInput", { id: item.id })
			.then((r) => {
				invalidate(rpc, ["inbox"]);
				if (r.via === "thread") {
					if (mounted)
						close.current(
							"bb Tasks has no workspace to write to for that thread, so bb's form opens there instead",
						);
					return;
				}
				if (!mounted) {
					void rpc.call("inbox.cancelSecretInput", { id: item.id, nonce: r.session.nonce }).catch(() => {});
					return;
				}
				live.current = r.session;
				setSession(r.session);
				setDeadline(clock.now() + r.session.expiresInMs);
				setPhase("open");
			})
			.catch((error: unknown) => {
				if (!mounted) return;
				setProblem(errorText(error));
				setPhase("closed");
			});
		return () => {
			mounted = false;
			const open = live.current;
			live.current = null;
			if (open)
				void rpc
					.call("inbox.cancelSecretInput", { id: item.id, nonce: open.nonce })
					.then(() => invalidate(rpc, ["inbox"]))
					.catch(() => {});
		};
	}, [rpc, item.id, attempt]);

	// Open: on screen and the first box focused, on a phone too.
	useEffect(() => {
		if (phase !== "open") return;
		root.current?.scrollIntoView?.({ block: "nearest" });
		first.current?.focus({ preventScroll: true });
	}, [phase]);

	const expired = phase === "open" && deadline !== null && now >= deadline;
	useEffect(() => {
		if (!expired) return;
		// The server's timer closes the session and labels the item; the values go now.
		live.current = null;
		setValues({});
		setSession(null);
		setProblem("The input expired. Nothing was written.");
		setPhase("closed");
		invalidate(rpc, ["inbox"]);
	}, [expired, rpc]);

	const cancel = () => {
		const open = live.current;
		live.current = null;
		setValues({});
		setSession(null);
		if (open)
			void rpc
				.call("inbox.cancelSecretInput", { id: item.id, nonce: open.nonce })
				.then(() => invalidate(rpc, ["inbox"]))
				.catch(() => {});
		close.current(open ? "Closed the input. Nothing was written." : null);
	};

	const save = async () => {
		const open = live.current;
		if (!open || phase !== "open") return;
		const empty = open.names.filter((name) => !values[name]);
		if (empty.length) {
			setProblem(`Fill in ${empty.join(", ")}.`);
			return;
		}
		// The same rules the server writes by: a value no env reader would read back exactly
		// is caught here, before Save spends the input. The words name the field only.
		for (const name of open.names) {
			const problem = encodeProblem(values[name] ?? "");
			if (problem) {
				setProblem(encodeProblemText(name, problem));
				return;
			}
		}
		const sent = values;
		live.current = null;
		setValues({});
		setProblem(null);
		setPhase("saving");
		try {
			await rpc.call("inbox.saveSecretInput", { id: item.id, nonce: open.nonce, values: sent });
			closed.current = true;
			onSavedRef.current(
				`Saved ${open.names.join(", ")} to ${open.path}${open.machine ? ` on ${open.machine}` : ""}`,
			);
			invalidate(rpc, ["inbox", "tasks"]);
		} catch (error) {
			invalidate(rpc, ["inbox"]);
			setSession(null);
			setProblem(errorText(error));
			setPhase("closed");
		}
	};

	if (phase === "opening")
		return (
			<section className="obt-secret obt-secret-input" aria-label="Secret input" aria-busy="true">
				<p className="obt-secret-line obt-muted">
					<I name="LockKeyhole" size={12} />
					<span>Opening the input…</span>
				</p>
			</section>
		);

	if (phase === "closed" || !session)
		return (
			<section className="obt-secret obt-secret-input obt-secret-failed" aria-label="Secret input" role="alert">
				<p className="obt-secret-line obt-bad">
					<I name="CircleAlert" size={12} />
					<span>{problem ?? "The input closed."}</span>
				</p>
				<div className="obt-secret-buttons">
					<Button small variant="ghost" onClick={() => close.current(null)}>
						Close
					</Button>
					<Button
						small
						variant="primary"
						onClick={() => {
							closed.current = false;
							setAttempt((n) => n + 1);
						}}
					>
						Open again
					</Button>
				</div>
			</section>
		);

	return (
		<form
			ref={root}
			id={formId}
			className="obt-secret obt-secret-input obt-secret-waiting"
			aria-label="Secret input"
			autoComplete="off"
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
			onClick={(event) => event.stopPropagation()}
		>
			<p className="obt-secret-line">
				<I name="LockKeyhole" size={12} />
				<span>
					Goes to <code className="obt-mono">{session.path}</code>
					{session.machine ? ` on ${session.machine}` : ""}, mode 600. Agents, the Inbox and the board
					never see the values.
				</span>
				<span className="obt-grow" />
				{deadline !== null && (
					<span className="obt-secret-left obt-mono" aria-live="off">
						<I name="Clock" size={12} />
						{timeLeft(deadline, now)}
					</span>
				)}
			</p>
			{session.replaces.length > 0 && (
				<p className="obt-small obt-secret-replaces" data-replaces={session.replaces.join(",")}>
					<I name="CircleAlert" size={12} />
					<span>
						Save replaces the value{session.replaces.length > 1 ? "s" : ""} the file has for{" "}
						<code className="obt-mono">{session.replaces.join(", ")}</code>.
					</span>
				</p>
			)}
			<div className="obt-secret-fields">
				{session.names.map((name, index) => (
					<label key={name} className="obt-secret-field">
						<span className="obt-mono obt-small">{name}</span>
						<input
							ref={index === 0 ? first : undefined}
							className="obt-secret-box"
							type="password"
							name={`secret-${index}`}
							autoComplete="off"
							autoCorrect="off"
							autoCapitalize="off"
							spellCheck={false}
							data-1p-ignore
							data-lpignore="true"
							disabled={phase === "saving"}
							value={values[name] ?? ""}
							onChange={(event) => {
								const next = event.target.value;
								setValues((all) => ({ ...all, [name]: next }));
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									cancel();
								}
							}}
						/>
					</label>
				))}
			</div>
			{problem && (
				<p className="obt-small obt-bad" role="alert">
					{problem}
				</p>
			)}
			<div className="obt-secret-buttons">
				<Button small variant="ghost" onClick={cancel} disabled={phase === "saving"}>
					Cancel
				</Button>
				<Button small variant="primary" type="submit" disabled={phase === "saving"}>
					{phase === "saving" ? "Saving…" : "Save"}
				</Button>
			</div>
		</form>
	);
}
