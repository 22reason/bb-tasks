import { useState } from "react";
import type { Config } from "../shared/model";
import { clientId, dateTime, errorText } from "../lib/format";
import { invalidate, useOverview } from "../hooks/data";
import { useKeys } from "../hooks/keys";
import {
	ActorName,
	Button,
	Empty,
	Kbd,
	Loading,
	Prose,
} from "../components/tasks/parts";
import { TextBox } from "../components/tasks/text-box";

/**
 * The standing orders: replies in bb/orders, newest wins. Saving posts a full
 * new version after the one you edited, so a stale save fails and keeps your text.
 */
export function OrdersPage() {
	const overview = useOverview();
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [base, setBase] = useState<string | null>(null);
	const config = overview.data?.registry.config;
	useKeys({ e: () => (editing ? false : start(config ?? null)) }, !editing);
	const start = (config: Config | null) => {
		setBase(config?.orders?.messageId ?? null);
		setDraft(draft ?? config?.orders?.text ?? "");
		setEditing(true);
		setError(null);
	};
	if (!overview.data) return <Loading text="Reading the standing orders…" />;
	const orders = config?.orders ?? null;
	const stale = editing && base !== (orders?.messageId ?? null);
	return (
		<div className="obt-page obt-orders">
			<div className="obt-page-head">
				<h1 className="obt-h1">Standing orders</h1>
				<span className="obt-muted obt-small">
					Main and every orchestrator get these word for word when their session
					starts.
				</span>
			</div>
			{orders ? (
				<p className="obt-small obt-muted">
					Version #{orders.messageId} by <ActorName actor={orders.by} />,{" "}
					{dateTime(orders.at)}
				</p>
			) : null}
			{!editing &&
				(orders ? (
					<div className="obt-paper">
						<Prose content={orders.text} />
					</div>
				) : (
					<Empty title="No standing orders yet" />
				))}
			{stale && (
				<p className="obt-send-error" role="alert">
					Someone saved a newer version while you edited. Saving now would
					replace it, so copy your text, reload and edit again.
				</p>
			)}
			{error && (
				<p className="obt-send-error" role="alert">
					{error}
				</p>
			)}
			{editing ? (
				<TextBox
					key={base ?? "first"}
					label="New version"
					initial={draft ?? ""}
					submitLabel="Save as a new version"
					required
					busy={busy}
					rows={14}
					onCancel={() => {
						setEditing(false);
						setDraft(null);
					}}
					onSubmit={async (text) => {
						setDraft(text);
						setBusy(true);
						try {
							await overview.rpc.call("orders.post", {
								text,
								after: base,
								clientId: clientId(),
							});
							setEditing(false);
							setDraft(null);
							setError(null);
							invalidate(overview.rpc, ["config"]);
						} catch (cause) {
							setError(`Not saved: ${errorText(cause)}`);
						} finally {
							setBusy(false);
						}
					}}
				/>
			) : (
				<Button variant="primary" small onClick={() => start(config ?? null)}>
					Edit as a new version <Kbd k="e" />
				</Button>
			)}
		</div>
	);
}
