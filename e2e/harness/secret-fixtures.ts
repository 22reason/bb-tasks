// One secret item per state of bb's secret form, for secret-form.spec.ts. Times are relative to
// the real clock: the card's countdown runs on it.
import type { InboxEntry, SecretFormState } from "../../shared/model";
import {
	answerFixture,
	asEntry,
	itemFixture,
	secretFormFixture,
} from "../../app/test-fixtures";

export const SECRET_FORM_IDS: Record<SecretFormState, string> = {
	asking: "5150",
	waiting: "5151",
	written: "5152",
	cancelled: "5153",
	expired: "5154",
	submitted: "5155",
	failed: "5156",
	unconfirmed: "5157",
};

/** A secret item with two names and nothing filled in yet: secret-input.spec.ts opens the input on it. */
export const SECRET_INPUT_ID = "5158";
export function secretInputEntry(clock = Date.now()): InboxEntry {
	return asEntry(
		itemFixture("secret", {
			id: SECRET_INPUT_ID,
			createdAt: clock - 3600_000,
			ask: {
				ask: "Add the receipts API keys",
				secret: {
					names: ["RECEIPTS_TOKEN", "RECEIPTS_SIGNING_SECRET"],
					writeEnv: ".env",
					purpose: "Read receipts",
					thread: "thr_worker00001",
				},
			},
		}),
	);
}

/** Written items are answered at once, so they sit in Answered; the rest wait in the Inbox. */
export function secretFormEntries(clock = Date.now()): {
	waiting: InboxEntry[];
	answered: InboxEntry[];
} {
	const entries = (Object.keys(SECRET_FORM_IDS) as SecretFormState[]).map(
		(state) =>
			asEntry(
				itemFixture("secret", {
					id: SECRET_FORM_IDS[state],
					createdAt: clock - 2 * 3600_000,
					ask: {
						ask: `Add the receipts API key (${state})`,
						secret: {
							names: ["RECEIPTS_TOKEN", "RECEIPTS_SIGNING_SECRET"],
							writeEnv: ".env",
							purpose: "Read receipts",
							thread: "thr_worker00001",
						},
					},
					secretForm: secretFormFixture(state, {
						at: clock - 90_000,
						names: ["RECEIPTS_TOKEN", "RECEIPTS_SIGNING_SECRET"],
						expiresAt: state === "waiting" ? clock + 7 * 60_000 + 20_000 : null,
						path:
							state === "asking"
								? null
								: "/Users/ada/.bb/workspaces/thr_worker00001/.env",
					}),
					...(state === "written"
						? {
								status: {
									is: "with_agent" as const,
									answer: answerFixture({
										action: "secret_added",
										text: "Added in bb secrets.\n\nRECEIPTS_TOKEN, RECEIPTS_SIGNING_SECRET written to .env on laptop.",
										at: clock - 60_000,
									}),
									delivery: {
										status: "started" as const,
										thread: "thr_orchlin0001",
										at: clock - 60_000,
										error: null,
									},
									claimedUntil: null,
								},
							}
						: {}),
				}),
			),
	);
	return {
		waiting: entries.filter(
			(e) => e.is === "item" && e.item.secretForm?.state !== "written",
		),
		answered: entries.filter(
			(e) => e.is === "item" && e.item.secretForm?.state === "written",
		),
	};
}
