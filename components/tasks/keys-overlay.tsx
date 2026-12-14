import { KEYS } from "../../shared/contract";
import { Kbd, Modal } from "./parts";

const SCOPES: { scope: string; title: string }[] = [
	{ scope: "global", title: "Anywhere" },
	{ scope: "list", title: "Lists" },
	{ scope: "card", title: "Inbox card" },
	{ scope: "task", title: "Task page" },
	{ scope: "board", title: "Board" },
	{ scope: "orders", title: "Standing orders" },
];

/** `?`: every key, from the same KEYS map the handlers read. */
export function KeysOverlay({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Modal
			open={open}
			onOpenChange={onOpenChange}
			title="Keys"
			description="Every action has a key. Esc closes this."
		>
			<div className="obt-keys-grid">
				{SCOPES.map(({ scope, title }) => {
					const keys = KEYS.filter((key) => key.scope === scope);
					if (!keys.length) return null;
					return (
						<section key={scope} aria-label={title}>
							<h3 className="obt-label">{title}</h3>
							<dl>
								{keys.map((key) => (
									<div key={`${scope}:${key.key}`} className="obt-key-line">
										<dt>
											{key.key.split(" / ").map((part, index) => (
												<span key={part}>
													{index > 0 && " / "}
													{part.split(" ").map((one) => (
														<Kbd key={one} k={one} />
													))}
												</span>
											))}
										</dt>
										<dd>{key.does}</dd>
									</div>
								))}
							</dl>
						</section>
					);
				})}
			</div>
		</Modal>
	);
}
