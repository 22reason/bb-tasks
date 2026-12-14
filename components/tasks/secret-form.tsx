// Filling in a secret item: where it stands, on the row and in the card. The server follows it
// (server/secret-form.ts); this only reads item.secretForm. The input itself is secret-input.tsx.
import { useEffect, useState } from "react";
import type { Item, SecretForm } from "../../shared/model";
import { time } from "../../lib/format";
import { clock } from "../../lib/clock";
import { Glyph, I } from "./parts";
import "./secret-form.css";

/** Seconds tick while a deadline shows; nothing runs otherwise. */
function useClock(active: boolean) {
	const [now, setNow] = useState(() => clock.now());
	useEffect(() => {
		if (!active) return;
		setNow(clock.now());
		const timer = window.setInterval(() => setNow(clock.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	return now;
}

/** "7:05 left" under an hour, "2h 5m left" past it. */
export function timeLeft(expiresAt: number, now: number): string {
	const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
	if (seconds >= 3600)
		return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m left`;
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} left`;
}

const threadName = (form: SecretForm) => form.threadTitle ?? form.thread;

/** One short phrase for the Inbox row. */
export function secretFormTag(form: SecretForm, now: number): string {
	switch (form.state) {
		case "asking":
			return "Asking the thread";
		case "waiting": {
			const what = form.via === "inbox" ? "Input open" : "Form open";
			return form.expiresAt !== null ? `${what}, ${timeLeft(form.expiresAt, now)}` : what;
		}
		case "submitted":
			return "Confirming the write";
		case "written":
			return "Written";
		case "cancelled":
			return form.via === "inbox" ? "Input closed" : "Form closed";
		case "expired":
			return form.via === "inbox" ? "Input expired" : "Form expired";
		case "failed":
			return "Write failed";
		case "unconfirmed":
			return "Write unconfirmed";
	}
}

export function SecretFormTag({ item }: { item: Item }) {
	const form = item.secretForm;
	const ticking = form?.state === "waiting" && form.expiresAt !== null;
	const now = useClock(ticking);
	if (!form || (item.status.is !== "waiting" && form.state !== "written"))
		return null;
	const bad =
		form.state === "cancelled" ||
		form.state === "expired" ||
		form.state === "failed" ||
		form.state === "unconfirmed";
	return (
		<span
			className={`obt-secret-tag obt-secret-tag-${form.state} ${bad ? "obt-bad" : ""}`}
			data-secret-form={form.state}
		>
			· {secretFormTag(form, now)}
		</span>
	);
}

/**
 * The card's account: before the first click, while bb asks the thread, while the input or the
 * form is open (with the time left), once the file is written, or why it closed. "Fill in
 * secrets", "Use bb's form in the thread" and "Open the form" are the card's own buttons
 * (lib/card.ts).
 */
export function SecretFormPanel({ item }: { item: Item }) {
	const form = item.secretForm;
	const secret = item.ask.secret;
	const ticking = form?.state === "waiting" && form.expiresAt !== null;
	const now = useClock(ticking || form?.state === "asking");
	if (item.ask.kind !== "secret" || !secret) return null;
	const names = (form?.names.length ? form.names : secret.names).join(", ");
	if (!form)
		return (
			<section
				className="obt-secret"
				data-secret-form="none"
				aria-label="Secret form"
			>
				<p className="obt-secret-line">
					<I name="LockKeyhole" size={12} />
					<span>
						Fill in secrets opens a masked input here for{" "}
						<code className="obt-mono">{names}</code>. bb Tasks writes the
						values to <code className="obt-mono">{secret.writeEnv ?? ".env"}</code>{" "}
						on the thread's machine.
						{item.secretOverwrite ? " The item lets it replace those names if the file sets them." : ""}{" "}
						Agents, the Inbox and the board never see them.
					</span>
				</p>
			</section>
		);

	const body = (() => {
		switch (form.state) {
			case "asking":
				return (
					<>
						<p className="obt-secret-line">
							<Glyph kind="working" size={12} />
							<span>
								Asked <strong>{threadName(form)}</strong> to open bb's secret
								form <span className="obt-muted obt-mono">{time(form.at)}</span>
							</span>
						</p>
						<p className="obt-small obt-muted">
							The form shows in that thread. Its 10 minutes start when it opens.
						</p>
					</>
				);
			case "waiting":
				if (form.via === "inbox")
					return (
						<>
							<p className="obt-secret-line">
								<I name="LockKeyhole" size={12} />
								<span>The input is open on another screen</span>
								<span className="obt-grow" />
								{form.expiresAt !== null && (
									<span className="obt-secret-left obt-mono">
										<I name="Clock" size={12} />
										{timeLeft(form.expiresAt, now)}
									</span>
								)}
							</p>
							<p className="obt-small obt-muted">
								Fill in secrets here opens a new one and closes that one.
							</p>
						</>
					);
				return (
					<>
						<p className="obt-secret-line">
							<I name="LockKeyhole" size={12} />
							<span>
								bb's secret form is open in <strong>{threadName(form)}</strong>
							</span>
							<span className="obt-grow" />
							{form.expiresAt !== null && (
								<span className="obt-secret-left obt-mono">
									<I name="Clock" size={12} />
									{timeLeft(form.expiresAt, now)}
								</span>
							)}
						</p>
						{form.path && (
							<p className="obt-small obt-muted obt-secret-path">
								Writes <code className="obt-mono">{names}</code> to{" "}
								<code className="obt-mono">{form.path}</code>
							</p>
						)}
					</>
				);
			case "submitted":
				return (
					<>
						<p className="obt-secret-line">
							<Glyph kind="working" size={12} />
							<span>
								You submitted the form. bb is writing{" "}
								<code className="obt-mono">{names}</code> to{" "}
								<code className="obt-mono">{form.path ?? "the env file"}</code>{" "}
								<span className="obt-muted obt-mono">{time(form.at)}</span>
							</span>
						</p>
						<p className="obt-small obt-muted">
							The item closes once the thread confirms bb wrote the file.
						</p>
					</>
				);
			case "failed":
				return (
					<>
						<p className="obt-secret-line obt-bad">
							<I name="CircleAlert" size={12} />
							<span>
								{form.via === "inbox" ? "bb Tasks" : "bb"} didn't write the file
								{form.reason ? `: ${form.reason}.` : "."}{" "}
								<span className="obt-muted obt-mono">{time(form.at)}</span>
							</span>
						</p>
						<p className="obt-small obt-muted">
							Fill in secrets opens {form.via === "inbox" ? "the input" : "the form"}{" "}
							again on this item.
						</p>
					</>
				);
			case "unconfirmed":
				return (
					<>
						<p className="obt-secret-line obt-bad">
							<I name="CircleAlert" size={12} />
							<span>
								You submitted the form, but the thread never said whether bb
								wrote the file.{" "}
								<span className="obt-muted obt-mono">{time(form.at)}</span>
							</span>
						</p>
						<p className="obt-small obt-muted">
							If <code className="obt-mono">{form.path ?? "the env file"}</code>{" "}
							has them, press Done, it's added. Otherwise Fill in secrets opens
							the form again on this item.
						</p>
					</>
				);
			case "written":
				return (
					<p className="obt-secret-line">
						<Glyph kind="ok" size={12} />
						<span>
							{form.via === "inbox" ? "bb Tasks" : "bb"} wrote{" "}
							<code className="obt-mono">{names}</code> to{" "}
							<code className="obt-mono">{form.path ?? "the env file"}</code>
							{form.machine ? ` on ${form.machine}` : ""}{" "}
							<span className="obt-muted obt-mono">{time(form.at)}</span>
						</span>
					</p>
				);
			case "cancelled":
			case "expired":
				return (
					<>
						<p className="obt-secret-line obt-bad">
							<I name="CircleAlert" size={12} />
							<span>
								{`The ${form.via === "inbox" ? "input" : "form"} ${
									form.state === "expired" ? "expired" : "closed"
								}`}
								{form.reason ? `: ${form.reason}.` : "."}{" "}
								<span className="obt-muted obt-mono">{time(form.at)}</span>
							</span>
						</p>
						<p className="obt-small obt-muted">
							Nothing was written. Fill in secrets opens{" "}
							{form.via === "inbox" ? "the input" : "the form"} again on this item.
						</p>
					</>
				);
		}
	})();

	return (
		<section
			className={`obt-secret obt-secret-${form.state}`}
			data-secret-form={form.state}
			aria-label="Secret form"
			aria-live="polite"
		>
			{body}
		</section>
	);
}
