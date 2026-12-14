import { useState } from "react";
import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import {
	type BareHold,
	type InboxEntry,
	type Item,
	type OutputAction,
	type Step,
	takesOutput,
} from "../../shared/model";
import {
	type CardCommand,
	type CardKey,
	answerWords,
	cardKeys,
	copyText,
	entryId,
} from "../../lib/card";
import {
	KIND_LABELS,
	age,
	answerId,
	dateTime,
	deadline,
	deliveryText,
	errorText,
	itemStatusText,
	time,
	tomorrowAtNine,
} from "../../lib/format";
import { paths } from "../../lib/route";
import { invalidate, useAnswerQueue, useQueueState } from "../../hooks/data";
import type { Rpc } from "../../hooks/data";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { RpcContract } from "../../shared/contract";
import {
	ActorName,
	Button,
	CopyButton,
	Glyph,
	I,
	Kbd,
	LinkedText,
	ProjectChip,
	ProjectSquare,
	Prose,
	copy,
} from "./parts";
import { NextActor } from "./next-actor";
import { TextBox } from "./text-box";
import { evidenceNotes, Materials, TaskMaterials } from "../materials/materials";
import { SecretFormPanel } from "./secret-form";
import { SecretInput } from "./secret-input";
import { useMediaQuery } from "../ui/hooks/use-media-query";

export const YOU_DO = "Agents won't run this. You do.";

/** Narrow or touch screens open threads in place; elsewhere beside the panel. */
const PHONE = "(max-width: 760px), (hover: none) and (pointer: coarse)";

/** "secret": bb Tasks' masked input, which holds its own values; the card only knows it's open. */
type Box = "reply" | "output" | "dismiss" | "secret" | null;

/** The card's own state: the open box, the step `c` copies, the last notice. */
export type CardState = {
	box: Box;
	/** The answer the output box sends. */
	then?: OutputAction;
	step: number;
	notice: string | null;
};

const fresh: CardState = { box: null, step: 0, notice: null };

const OUTPUT_SUBMIT: Record<OutputAction, string> = {
	done: "Done",
	looks_good: "Looks good",
	approve: "Approve",
};

/**
 * Runs a card command. Answers and dismissals wait in the undo queue; snooze,
 * copy, secret and Send again happen at once. `onAnswered` selects the next card.
 */
export function useCardActions(onAnswered?: (entry: InboxEntry) => void) {
	const rpc = useRpc<RpcContract>();
	const queue = useAnswerQueue();
	const queueState = useQueueState(queue);
	const navigate = useBbNavigate();
	const phone = useMediaQuery(PHONE);
	const [states, setStates] = useState<Record<string, CardState>>({});
	/** One line the page shows for a few seconds: what happened to a card that left the list. */
	const [flash, setFlash] = useState<{ text: string; at: number } | null>(null);
	const say = (text: string) => setFlash({ text, at: Date.now() });
	const stateOf = (id: string) => states[id] ?? fresh;
	const patch = (id: string, next: Partial<CardState>) =>
		setStates((all) => ({ ...all, [id]: { ...(all[id] ?? fresh), ...next } }));

	const hold = (
		entry: InboxEntry,
		words: string,
		send: (rpc: Rpc) => Promise<unknown>,
	) => {
		const id = entryId(entry);
		patch(id, { box: null, notice: null });
		queue.hold(id, words, () => send(rpc));
		onAnswered?.(entry);
	};

	const answer = (
		entry: InboxEntry,
		command: Extract<CardCommand, { do: "answer" }>,
	) => {
		const id = entryId(entry);
		// Done, Looks good and Approve stay locked until the output is pasted.
		if (
			entry.is === "item" &&
			entry.item.ask.needsOutput &&
			takesOutput(command.action) &&
			!command.text?.trim()
		) {
			patch(id, { box: "output", then: command.action });
			return;
		}
		const given = {
			action: command.action,
			...(command.option !== undefined ? { option: command.option } : {}),
			...(command.text ? { text: command.text } : {}),
		};
		// The same answer sent again for this card reuses its client id.
		const once = answerId(id, given);
		hold(entry, answerWords(entry, command), async (rpc) => {
			const result = await rpc.call("inbox.answer", {
				id,
				...given,
				clientId: once.id,
			});
			once.sent();
			return result;
		});
	};

	const run = async (entry: InboxEntry, command: CardCommand) => {
		const id = entryId(entry);
		const state = stateOf(id);
		try {
			switch (command.do) {
				case "answer":
					return answer(entry, command);
				case "box":
					return patch(id, { box: command.box, then: command.then });
				case "snooze":
					// Snoozing clears the card like an answer: the next one is selected.
					onAnswered?.(entry);
					await rpc.call("inbox.snooze", {
						id,
						until: command.until === "tomorrow" ? tomorrowAtNine() : "change",
					});
					invalidate(rpc, ["inbox"]);
					return patch(id, {
						notice:
							command.until === "tomorrow"
								? "Snoozed until 9:00 tomorrow"
								: "Snoozed until it changes",
					});
				case "unsnooze":
					await rpc.call("inbox.unsnooze", { id });
					invalidate(rpc, ["inbox"]);
					return patch(id, { notice: "Back in the Inbox" });
				case "copy": {
					if (entry.is !== "item") return;
					const steps = entry.item.ask.steps;
					const at = copyable(steps, state.step);
					const text = at === null ? null : copyText(steps[at]!);
					if (at === null || text === null) return;
					const ok = await copy(text);
					return patch(id, {
						notice: ok ? `Copied step ${at + 1}` : "Couldn't copy",
						step: ok ? nextCopyable(steps, at) : at,
					});
				}
				case "step": {
					if (entry.is !== "item") return;
					const count = entry.item.ask.steps.length;
					return patch(id, {
						step: Math.min(
							Math.max(state.step + command.by, 0),
							Math.max(count - 1, 0),
						),
					});
				}
				case "secret":
					if (entry.is !== "item" || entry.item.status.is !== "waiting") return;
					return patch(id, { box: "secret", notice: null });
				case "secretThread": {
					patch(id, { box: null });
					const { form } = await rpc.call("inbox.requestSecret", { id });
					invalidate(rpc, ["inbox"]);
					return patch(id, {
						notice:
							form.state === "asking"
								? "Asked the thread to open bb's secret form"
								: "bb's secret form is open in the thread",
					});
				}
				case "thread":
					return navigate.toThread(
						command.thread,
						phone ? undefined : { split: true },
					);
				case "redeliver": {
					const { delivery } = await rpc.call("inbox.redeliver", {
						replyId: command.replyId,
					});
					invalidate(rpc, ["inbox"]);
					return patch(id, { notice: deliveryText(delivery) });
				}
				case "open": {
					const key =
						entry.is === "item" ? entry.item.task?.key : entry.hold.task.key;
					if (key)
						navigate.toPluginPanel("tasks", { subPath: paths.task(key) });
					return;
				}
			}
		} catch (cause) {
			patch(id, { notice: errorText(cause) });
		}
	};

	const dismiss = (entry: InboxEntry, reason: string) => {
		const once = answerId(entryId(entry), { action: "dismiss", reason });
		hold(
			entry,
			reason ? `Dismissed: ${reason}` : "Dismissed",
			async (rpc) => {
				const result = await rpc.call("inbox.dismiss", {
					id: entryId(entry),
					...(reason ? { reason } : {}),
					clientId: once.id,
				});
				once.sent();
				return result;
			},
		);
	};

	/** The secret input saved: the item is answered and leaves the list, so the page says it. */
	const saved = (entry: InboxEntry, notice: string) => {
		patch(entryId(entry), { box: null, notice });
		say(notice);
		onAnswered?.(entry);
	};

	return { run, dismiss, answer, stateOf, patch, queue, queueState, flash, saved };
}

export type CardActions = ReturnType<typeof useCardActions>;

function copyable(steps: Step[], from: number): number | null {
	for (let i = 0; i < steps.length; i++) {
		const at = (from + i) % steps.length;
		if (copyText(steps[at]!) !== null) return at;
	}
	return null;
}
function nextCopyable(steps: Step[], from: number): number {
	return copyable(steps, from + 1) ?? from;
}

/** The keys the focused card accepts, plus undo while an answer waits. */
export function CardFooter({
	entry,
	canUndo,
}: {
	entry: InboxEntry | null;
	canUndo: boolean;
}) {
	const keys = entry ? cardKeys(entry) : [];
	return (
		<footer className="obt-key-footer" aria-label="Keys for this card">
			{keys.map((key) => (
				<span
					key={key.key}
					className={key.primary ? "obt-key-primary" : undefined}
				>
					<Kbd k={key.key} />
					{key.label}
				</span>
			))}
			{canUndo && (
				<span>
					<Kbd k="u" />
					Undo
				</span>
			)}
			<span className="obt-grow" />
			<span>
				<Kbd k="j" />
				<Kbd k="k" />
				Move
			</span>
			<span>
				<Kbd k="?" />
				Keys
			</span>
		</footer>
	);
}

function KeyButton({
	cardKey,
	onRun,
}: {
	cardKey: CardKey;
	onRun: () => void;
}) {
	return (
		<Button
			small
			variant={cardKey.primary ? "primary" : "default"}
			onClick={(event) => {
				event.stopPropagation();
				onRun();
			}}
		>
			{cardKey.label}
			<Kbd k={cardKey.key} />
		</Button>
	);
}

function Steps({ item, focused }: { item: Item; focused: number }) {
	const steps = item.ask.steps;
	if (!steps.length) return null;
	return (
		<section className="obt-steps" aria-label="Steps">
			<h3 className="obt-label">Steps</h3>
			<ol className="obt-step-list">
				{steps.map((step, index) => (
					<li key={index} data-focused={index === focused || undefined}>
						<p className="obt-step-do">
							<LinkedText text={step.do} />
						</p>
						<p className="obt-small obt-step-where">
							<I name="MapPin" size={12} />
							<span>
								<LinkedText text={step.where} />
							</span>
						</p>
						{step.values.map(({ label, value }, valueIndex) => (
							<div className="obt-step-value" key={valueIndex}>
								<span className="obt-small obt-muted">{label}</span>
								<code className="obt-mono">{value}</code>
								<CopyButton label={label} value={value} />
							</div>
						))}
						{step.command && (
							<div className="obt-step-command">
								<pre className="obt-mono">
									<code>{step.command}</code>
								</pre>
								<CopyButton label="command" value={step.command} />
							</div>
						)}
						<p className="obt-small obt-muted">
							Check: <LinkedText text={step.check} />
						</p>
					</li>
				))}
			</ol>
		</section>
	);
}

function Details({ content }: { content: string }) {
	const [open, setOpen] = useState(false);
	return (
		<div className="obt-details">
			<Button
				small
				variant="ghost"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<I name={open ? "ChevronDown" : "ChevronRight"} size={12} />
				Details
			</Button>
			{open && (
				<div className="obt-paper obt-details-body">
					<Prose content={content} />
				</div>
			)}
		</div>
	);
}

function When({ item, now }: { item: Item; now: number }) {
	if (item.dueAt !== null)
		return (
			<span className="obt-deadline" title={dateTime(item.dueAt)}>
				<I name="Clock" size={12} />
				Due {deadline(item.dueAt, now)}
			</span>
		);
	return <span className="obt-muted obt-mono">{age(item.createdAt, now)}</span>;
}

function ItemHead({ item, now }: { item: Item; now: number }) {
	const navigate = useBbNavigate();
	return (
		<div className="obt-card-meta">
			<span className={`obt-kind obt-kind-${item.ask.kind}`}>
				{KIND_LABELS[item.ask.kind]}
			</span>
			{item.task ? (
				<button
					type="button"
					className="obt-text-button obt-mono"
					onClick={() =>
						navigate.toPluginPanel("tasks", {
							subPath: paths.task(item.task!.key),
						})
					}
					title={item.task.title}
				>
					<ProjectSquare
						color={item.project?.color ?? null}
						name={item.project?.name}
					/>
					{item.task.key}
				</button>
			) : (
				<ProjectChip project={item.project} />
			)}
			{item.number !== null && (
				<span className="obt-muted obt-mono">#{item.number}</span>
			)}
			<span className="obt-muted">
				from <ActorName actor={item.owner} />
			</span>
			<span className="obt-grow" />
			{item.snoozedNow && item.snooze && (
				<span className="obt-tag">
					<I name="AlarmClock" size={12} />
					{item.snooze.until === "change"
						? "Snoozed until it changes"
						: `Snoozed to ${time(item.snooze.until)}`}
				</span>
			)}
			<When item={item} now={now} />
		</div>
	);
}

function AnsweredState({ item }: { item: Item }) {
	const status = item.status;
	const answer =
		status.is === "with_agent" || status.is === "resolved"
			? status.answer
			: null;
	const delivery = status.is === "with_agent" ? status.delivery : null;
	return (
		<div className="obt-answered">
			{answer && (
				<p>
					<strong>You:</strong> {answer.text || answer.action}{" "}
					<span className="obt-muted obt-mono">{time(answer.at)}</span>
				</p>
			)}
			<p
				className={`obt-delivery ${delivery?.status === "failed" ? "obt-bad" : "obt-muted"}`}
				data-delivery={delivery?.status ?? "none"}
			>
				<Glyph
					kind={
						delivery?.status === "failed"
							? "failed"
							: status.is === "resolved"
								? "ok"
								: delivery?.status === "sending" || !delivery
									? "working"
									: "done"
					}
					size={12}
				/>
				{status.is === "with_agent"
					? deliveryText(delivery)
					: itemStatusText(status)}
			</p>
		</div>
	);
}

export function ItemCard({
	item,
	actions,
	now,
	compact = false,
}: {
	item: Item;
	actions: CardActions;
	now: number;
	compact?: boolean;
}) {
	const entry: InboxEntry = { is: "item", item };
	const state = actions.stateOf(item.id);
	const keys = cardKeys(entry);
	const failed = actions.queueState.failed[item.id];
	const { ask } = item;
	const optionKeys = keys.filter((key) => /^[1-8]$/.test(key.key));
	const buttons = keys.filter(
		(key) =>
			!/^[1-8]$/.test(key.key) &&
			key.key !== "shift+j" &&
			key.key !== "enter" &&
			key.key !== "c",
	);
	const waiting = item.status.is === "waiting";
	// Evidence the Materials list shows is left out here; the rest stays a note.
	const notes = evidenceNotes(ask.evidence, item.materials ?? []);
	return (
		<article
			className={`obt-card ${compact ? "obt-card-compact" : ""}`}
			data-card={item.id}
			data-kind={ask.kind}
			aria-label={ask.ask}
		>
			<ItemHead item={item} now={now} />
			<h2 className="obt-card-ask">{ask.ask}</h2>
			{ask.why && (
				<p className="obt-card-why">
					<LinkedText text={ask.why} />
				</p>
			)}
			<NextActor item={item} />
			{item.bb?.is === "failure" && (
				<p className="obt-small obt-bad">
					<I name="CircleAlert" size={12} /> Thread {item.bb.thread} failed
					{item.bb.request ? `: ${item.bb.request}` : ""}
				</p>
			)}
			{item.bb?.is === "native" && (
				<p className="obt-small obt-muted">
					bb is asking for thread {item.bb.thread}. Your answer goes straight
					back to it.
				</p>
			)}
			{ask.legacy && (
				<p className="obt-small obt-muted">
					Filed before the board rules; some limits don't apply.
				</p>
			)}
			{failed && (
				<p className="obt-send-error" role="alert">
					<I name="CircleAlert" size={12} /> Couldn't send: {failed}
				</p>
			)}
			{ask.options.length > 0 && (
				<ol className="obt-options" aria-label="Options">
					{ask.options.map((option, index) => {
						const key = optionKeys[index];
						const picked = ask.pick === index;
						return (
							<li key={index}>
								<button
									type="button"
									className={`obt-option ${picked ? "obt-option-pick" : ""}`}
									disabled={!waiting || !key}
									onClick={(event) => {
										event.stopPropagation();
										if (key) void actions.run(entry, key.command);
									}}
								>
									<Kbd k={String(index + 1)} />
									<span className="obt-option-text">
										<span>
											<LinkedText text={option.label} links={false} />
										</span>
										{option.detail && (
											<span className="obt-small obt-muted">
												<LinkedText text={option.detail} links={false} />
											</span>
										)}
									</span>
									{picked && (
										<span className="obt-pick-mark">Filer's pick</span>
									)}
								</button>
							</li>
						);
					})}
				</ol>
			)}
			{ask.kind === "secret" && waiting && state.box === "secret" ? (
				<SecretInput
					item={item}
					onClose={(notice) => actions.patch(item.id, { box: null, notice })}
					onSaved={(notice) => actions.saved(entry, notice)}
				/>
			) : (
				ask.kind === "secret" &&
				(waiting || item.secretForm?.state === "written") && (
					<SecretFormPanel item={item} />
				)
			)}
			{waiting && <Steps item={item} focused={state.step} />}
			{waiting && ask.steps.length > 0 && (
				<p className="obt-you-do">
					<I name="Hand" size={12} />
					{YOU_DO}
					{ask.agentCanRun ? " Or press e to hand it to an agent." : ""}
				</p>
			)}
			<Materials materials={item.materials ?? []} kind={ask.kind} compact={compact} />
			{notes.length > 0 && (
				<ul className="obt-evidence" aria-label="Evidence">
					{notes.map((evidence, index) => (
						<li key={index}>
							<I name="Paperclip" size={12} />
							{evidence.url ? (
								<UrlLink href={evidence.url} className="obt-prose-link">
									{evidence.label}
								</UrlLink>
							) : (
								<span>{evidence.label}</span>
							)}
							{evidence.path && (
								<code className="obt-mono obt-path">{evidence.path}</code>
							)}
							{evidence.detail && (
								<span className="obt-muted">{evidence.detail}</span>
							)}
						</li>
					))}
				</ul>
			)}
			{ask.details && <Details content={ask.details} />}
			{!waiting && <AnsweredState item={item} />}
			{state.box === "output" && (
				<TextBox
					label="Paste the output"
					placeholder="Paste what the last step printed"
					hint={`${OUTPUT_SUBMIT[state.then ?? "done"]} unlocks once the output is here.`}
					submitLabel={OUTPUT_SUBMIT[state.then ?? "done"]}
					required
					rows={4}
					onCancel={() => actions.patch(item.id, { box: null })}
					onSubmit={(text) =>
						actions.answer(entry, {
							do: "answer",
							action: state.then ?? "done",
							text,
						})
					}
				/>
			)}
			{state.box === "reply" && (
				<TextBox
					label="Reply in words"
					submitLabel="Send"
					required
					onCancel={() => actions.patch(item.id, { box: null })}
					onSubmit={(text) =>
						actions.answer(entry, { do: "answer", action: "text", text })
					}
				/>
			)}
			{state.box === "dismiss" && (
				<TextBox
					label="Why dismiss it?"
					placeholder="Optional. The filer reads this."
					hint={
						item.stopsWork
							? "Work that needs this item stays waiting until its owner re-plans."
							: undefined
					}
					submitLabel="Dismiss"
					maxLength={480}
					rows={2}
					onCancel={() => actions.patch(item.id, { box: null })}
					onSubmit={(text) => actions.dismiss(entry, text)}
				/>
			)}
			{state.box === null && buttons.length > 0 && (
				<div className="obt-card-actions">
					{buttons.map((key) => (
						<KeyButton
							key={key.key}
							cardKey={key}
							onRun={() => void actions.run(entry, key.command)}
						/>
					))}
				</div>
			)}
			{state.notice && (
				<p className="obt-small obt-muted" role="status">
					{state.notice}
				</p>
			)}
		</article>
	);
}

export function HoldCard({
	hold,
	actions,
	now,
	compact = false,
}: {
	hold: BareHold;
	actions: CardActions;
	now: number;
	compact?: boolean;
}) {
	const entry: InboxEntry = { is: "hold", hold };
	const id = hold.task.id;
	const state = actions.stateOf(id);
	const failed = actions.queueState.failed[id];
	const keys = cardKeys(entry);
	return (
		<article
			className={`obt-card ${compact ? "obt-card-compact" : ""}`}
			data-card={id}
			data-kind={`hold-${hold.hold.kind}`}
			aria-label={hold.task.title}
		>
			<div className="obt-card-meta">
				<span className="obt-kind obt-kind-hold">Held: {hold.hold.kind}</span>
				<ProjectChip project={hold.task.project} label={hold.task.key} />
				<span className="obt-muted">
					by <ActorName actor={hold.task.owner} />
				</span>
				<span className="obt-grow" />
				<span className="obt-muted obt-mono">{age(hold.createdAt, now)}</span>
			</div>
			<h2 className="obt-card-ask">{hold.task.title}</h2>
			<p className="obt-card-why">
				<LinkedText text={hold.hold.reason} />
			</p>
			<p className="obt-small obt-muted">
				The task waits on you. Answering unblocks it and tells its owner.
			</p>
			<TaskMaterials id={id} compact={compact} />
			{failed && (
				<p className="obt-send-error" role="alert">
					Couldn't send: {failed}
				</p>
			)}
			{state.box === "reply" ? (
				<TextBox
					label="Reply in words"
					submitLabel="Send"
					required
					onCancel={() => actions.patch(id, { box: null })}
					onSubmit={(text) =>
						actions.answer(entry, { do: "answer", action: "text", text })
					}
				/>
			) : (
				<div className="obt-card-actions">
					{keys.map((key) => (
						<KeyButton
							key={key.key}
							cardKey={key}
							onRun={() => void actions.run(entry, key.command)}
						/>
					))}
				</div>
			)}
			{state.notice && (
				<p className="obt-small obt-muted" role="status">
					{state.notice}
				</p>
			)}
		</article>
	);
}

export function EntryCard(props: {
	entry: InboxEntry;
	actions: CardActions;
	now: number;
	compact?: boolean;
}) {
	const { entry, ...rest } = props;
	return entry.is === "item" ? (
		<ItemCard item={entry.item} {...rest} />
	) : (
		<HoldCard hold={entry.hold} {...rest} />
	);
}
