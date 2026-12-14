// What a focused Inbox card accepts. One table drives the key handler, the
// buttons and the footer, so a key the footer doesn't show never does anything.
import type {
	AnswerOnlyAction,
	BareHold,
	InboxEntry,
	Item,
	OutputAction,
	Step,
} from "../shared/model";

export type CardCommand =
	| { do: "answer"; action: AnswerOnlyAction; option?: number; text?: string }
	/** Opens a text box; the answer goes out when the user sends it. `then` is the output box's answer. */
	| { do: "box"; box: "reply" | "output" | "dismiss"; then?: OutputAction }
	| { do: "snooze"; until: "tomorrow" | "change" }
	| { do: "unsnooze" }
	| { do: "copy" }
	| { do: "step"; by: 1 | -1 }
	/** Opens bb Tasks' masked input in the card. */
	| { do: "secret" }
	/** bb's secret form in the requesting thread: the fallback. */
	| { do: "secretThread" }
	/** Opens a thread: split beside the panel on desktop, in place on a phone. */
	| { do: "thread"; thread: string }
	| { do: "redeliver"; replyId: string }
	| { do: "open" };

export type CardKey = {
	/** As the key handler names it: "1", "p", "shift+a". */
	key: string;
	/** As the footer shows it. */
	label: string;
	command: CardCommand;
	/** The one the card's main button runs. */
	primary?: boolean;
};

export const entryId = (entry: InboxEntry) =>
	entry.is === "item" ? entry.item.id : entry.hold.task.id;

/** A step the user can copy: it has a command or a value. */
export function copyText(step: Step): string | null {
	if (step.command) return step.command;
	if (step.values.length === 1) return step.values[0]?.value ?? null;
	if (step.values.length > 1)
		return step.values.map((value) => value.value).join("\n");
	return null;
}

const hasCopy = (steps: Step[]) =>
	steps.some((step) => copyText(step) !== null);

function itemKeys(item: Item): CardKey[] {
	const keys: CardKey[] = [];
	const { ask } = item;
	if (item.status.is !== "waiting") {
		const answer =
			item.status.is === "with_agent" || item.status.is === "resolved"
				? item.status.answer
				: null;
		const delivery =
			item.status.is === "with_agent" ? item.status.delivery : null;
		if (answer && delivery?.status === "failed")
			keys.push({
				key: "shift+r",
				label: "Send again",
				command: { do: "redeliver", replyId: answer.messageId },
				primary: true,
			});
		if (item.task)
			keys.push({ key: "enter", label: "Open task", command: { do: "open" } });
		return keys;
	}
	const pick = ask.pick;
	if (pick !== null && ask.options[pick])
		keys.push({
			key: "p",
			label: `Take the pick: ${ask.options[pick]?.label}`,
			command: { do: "answer", action: "pick", option: pick },
			primary: true,
		});
	ask.options.slice(0, 8).forEach((option, index) =>
		keys.push({
			key: String(index + 1),
			label: option.label,
			command: { do: "answer", action: "pick", option: index },
		}),
	);
	switch (ask.kind) {
		case "approval":
			keys.push(
				{
					key: "a",
					label: ask.needsOutput ? "Approve (paste the output)" : "Approve",
					command: ask.needsOutput
						? { do: "box", box: "output", then: "approve" }
						: { do: "answer", action: "approve" },
					primary: true,
				},
				{
					key: "shift+a",
					label: "Deny",
					command: { do: "answer", action: "deny" },
				},
			);
			break;
		case "action":
		case "blocked":
			keys.push({
				key: "d",
				label: ask.needsOutput ? "Done (paste the output)" : "Done",
				command: ask.needsOutput
					? { do: "box", box: "output", then: "done" }
					: { do: "answer", action: "done" },
				primary: true,
			});
			break;
		case "secret": {
			// While bb's form is open in the requesting thread, going there is the main move.
			const form = item.secretForm;
			const inThread =
				form?.via === "thread" &&
				(form.state === "asking" || form.state === "waiting");
			if (inThread)
				keys.push({
					key: "o",
					label: "Open the form",
					command: { do: "thread", thread: form.thread },
					primary: form.state === "waiting" || undefined,
				});
			keys.push({
				key: "n",
				label: "Fill in secrets",
				command: { do: "secret" },
				primary: !inThread || form.state !== "waiting" || undefined,
			});
			if (!inThread)
				keys.push({
					key: "b",
					label: "Use bb's form in the thread",
					command: { do: "secretThread" },
				});
			keys.push({
				key: "d",
				label: "Done, it's added",
				command: { do: "answer", action: "secret_added" },
			});
			break;
		}
		case "review":
			keys.push({
				key: "l",
				label: ask.needsOutput ? "Looks good (paste the output)" : "Looks good",
				command: ask.needsOutput
					? { do: "box", box: "output", then: "looks_good" }
					: { do: "answer", action: "looks_good" },
				primary: true,
			});
			break;
		case "failed":
			keys.push({
				key: "t",
				label: "Retry",
				command: { do: "answer", action: "retry" },
				primary: true,
			});
			break;
		case "decision":
		case "question":
			break;
	}
	if (ask.agentCanRun && ask.kind !== "approval")
		keys.push({
			key: "e",
			label: "Ask an agent",
			command: { do: "answer", action: "agent" },
		});
	keys.push({
		key: "r",
		label: "Reply",
		command: { do: "box", box: "reply" },
		primary:
			!keys.some((key) => key.primary) && ask.options.length === 0
				? true
				: undefined,
	});
	if (hasCopy(ask.steps)) {
		keys.push({ key: "c", label: "Copy step", command: { do: "copy" } });
		if (ask.steps.length > 1)
			keys.push({
				key: "shift+j",
				label: "Next step",
				command: { do: "step", by: 1 },
			});
	}
	if (item.snoozedNow)
		keys.push({ key: "s", label: "Unsnooze", command: { do: "unsnooze" } });
	else
		keys.push(
			{
				key: "s",
				label: "Snooze to 9:00",
				command: { do: "snooze", until: "tomorrow" },
			},
			{
				key: "shift+s",
				label: "Until it changes",
				command: { do: "snooze", until: "change" },
			},
		);
	keys.push({
		key: "x",
		label: "Dismiss",
		command: { do: "box", box: "dismiss" },
	});
	if (item.task)
		keys.push({ key: "enter", label: "Open task", command: { do: "open" } });
	return keys;
}

function holdKeys(hold: BareHold): CardKey[] {
	const keys: CardKey[] = [];
	if (hold.hold.kind === "review")
		keys.push({
			key: "l",
			label: "Looks good",
			command: { do: "answer", action: "looks_good" },
			primary: true,
		});
	else
		keys.push({
			key: "d",
			label: "Done",
			command: { do: "answer", action: "done" },
			primary: true,
		});
	keys.push(
		{ key: "r", label: "Reply", command: { do: "box", box: "reply" } },
		{ key: "enter", label: "Open task", command: { do: "open" } },
	);
	return keys;
}

export function cardKeys(entry: InboxEntry): CardKey[] {
	return entry.is === "item" ? itemKeys(entry.item) : holdKeys(entry.hold);
}

/** The key event, named the way KEYS and cardKeys name it. */
export function keyName(
	event: Pick<
		KeyboardEvent,
		"key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey"
	>,
): string {
	const mod = event.metaKey || event.ctrlKey ? "mod+" : "";
	if (event.altKey) return `alt+${event.key.toLowerCase()}`;
	if (event.key === "Enter") return `${mod}enter`;
	if (event.key === "Escape") return "esc";
	if (event.key === " ") return "space";
	if (mod || event.key.length > 1) return `${mod}${event.key.toLowerCase()}`;
	// "?" and "/" are themselves; a letter is shift+letter only when Shift is
	// held, so Caps Lock doesn't turn `a` into `shift+a`.
	if (/^[a-z]$/i.test(event.key)) {
		const letter = event.key.toLowerCase();
		return event.shiftKey ? `shift+${letter}` : letter;
	}
	return event.key;
}

/** Plain words for the answer, shown in the undo bar and as the reply's text. */
export function answerWords(
	entry: InboxEntry,
	command: Extract<CardCommand, { do: "answer" }>,
): string {
	if (command.text) return command.text;
	if (
		command.action === "pick" &&
		entry.is === "item" &&
		command.option !== undefined
	) {
		const option = entry.item.ask.options[command.option];
		const yours = entry.item.ask.pick === command.option;
		return option
			? `${option.label}${yours ? " (the filer's pick)" : ""}`
			: "Picked";
	}
	const words: Record<AnswerOnlyAction, string> = {
		pick: "Took the pick",
		text: "Replied",
		approve: "Approved",
		deny: "Denied",
		done: "Done",
		looks_good: "Looks good",
		retry: "Retry",
		agent: "Asked an agent to do it",
		secret_added: "Added the secret",
	};
	return words[command.action];
}
