import { useEffect, useId, useRef, useState } from "react";
import { Button, Kbd } from "./parts";
import { keyRootOf } from "../../hooks/keys";

/**
 * Every typed answer goes through this box: mod+enter sends, esc closes and
 * gives the keys back to the page. `required` keeps the send button locked
 * until there is text (Done with pasted output).
 */
export function TextBox({
	label,
	placeholder,
	submitLabel,
	required = false,
	initial = "",
	hint,
	busy = false,
	maxLength = 10_000,
	rows = 3,
	onSubmit,
	onCancel,
}: {
	label: string;
	placeholder?: string;
	submitLabel: string;
	required?: boolean;
	initial?: string;
	hint?: string;
	busy?: boolean;
	maxLength?: number;
	rows?: number;
	onSubmit: (text: string) => void | Promise<void>;
	onCancel: () => void;
}) {
	const [text, setText] = useState(initial);
	const id = useId();
	const ref = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		ref.current?.focus({ preventScroll: true });
	}, []);
	const locked = busy || (required && !text.trim());
	// Find the page root while the box is still in the DOM: closing it detaches
	// the textarea, and `closest` on a detached node finds nothing.
	const close = () => {
		const root = keyRootOf(ref.current);
		onCancel();
		root?.focus({ preventScroll: true });
	};
	const submit = async () => {
		if (locked) return;
		const root = keyRootOf(ref.current);
		await onSubmit(text.trim());
		if (!ref.current?.isConnected || document.activeElement === ref.current)
			root?.focus({ preventScroll: true });
	};
	return (
		<form
			className="obt-text-box"
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			<label htmlFor={id} className="obt-label">
				{label}
			</label>
			<textarea
				id={id}
				ref={ref}
				rows={rows}
				value={text}
				maxLength={maxLength}
				placeholder={placeholder}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						close();
					} else if (
						event.key === "Enter" &&
						(event.metaKey || event.ctrlKey)
					) {
						event.preventDefault();
						event.stopPropagation();
						void submit();
					}
				}}
			/>
			{hint && <p className="obt-small obt-muted">{hint}</p>}
			<div className="obt-row obt-text-box-actions">
				<Button
					type="submit"
					variant="primary"
					small
					disabled={locked}
					aria-disabled={locked}
				>
					{submitLabel}
					<Kbd k="mod+enter" />
				</Button>
				<Button small variant="ghost" onClick={close}>
					Cancel
					<Kbd k="esc" />
				</Button>
			</div>
		</form>
	);
}
