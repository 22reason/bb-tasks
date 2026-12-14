import type { Item } from "../../shared/model";
import { ActorName } from "./parts";

/**
 * Who acts next on an item: the user while it waits, then the owner in the
 * thread that gets the answer. Nothing once it is resolved or dismissed.
 */
export function NextActor({ item }: { item: Item }) {
	const { status, target } = item;
	// bb's own items say where the answer goes on their own line.
	if (item.bb || status.is === "resolved" || status.is === "dismissed")
		return null;
	const owner = (
		<>
			<ActorName actor={item.owner} />
			{target && (
				<>
					{" "}
					in <code className="obt-mono">{target}</code>
				</>
			)}
		</>
	);
	if (status.is === "with_agent")
		return (
			<p className="obt-small obt-next" data-next="owner">
				<strong>Next:</strong> {owner} acts on your answer.
			</p>
		);
	return (
		<p className="obt-small obt-next" data-next="you">
			<strong>Next:</strong> you.{" "}
			{target ? (
				<>Your answer goes to {owner}.</>
			) : (
				<span className="obt-bad">No thread is set to get your answer.</span>
			)}
		</p>
	);
}
