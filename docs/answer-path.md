# The answer path

What happens between the user clicking an answer in the Inbox and the orchestrator acting on it. Everything below is on OB; the plugin keeps no store of its own.

## The happy path

1. The UI calls `inbox.answer` with a `clientId` it made for that click.
2. The server checks the item can take the answer (the option exists, the item is still blocked). A bad answer is refused before any write.
3. As the user, it posts the answer as a reply on the item: the user's words, then a `bb.answer@1` block (`action`, `option`, `tookPick`). The idempotency id is `ui-<clientId>-1`, so a retried click makes one reply.
4. As the user, it unblocks the item. OB moves it to ready. On a retry the item is no longer blocked, so the server skips this step.
5. The plugin's `inbox` watcher (a tail of `inbox/` owned by `bb-tasks`) gets a match for the reply. The notifier pulls it and runs `route()`:
   - writes by agents (`bb-main`, `bb-orch`) and by the plugin itself are acked with `skip`;
   - the user's answer routes to the item's owner: the project's orchestrator, Main for Main's items, or, for the plugin's own items, whoever acts on the work task they name. A `wake` label overrides.
6. The notifier labels the reply `delivery=sending`, sends `[bb-tasks] Answer for LIN-7 ...` with `bb.sdk.threads.send`, then labels it `delivery=started|queued|steered` with `delivery.thread` and `delivery.at`. Then it acks the match.
7. The unblock event comes in as a second match. The reply right before it already carried the answer, so it is acked without a second send.
8. The orchestrator acts, then claims and completes the item. A work task that needed it becomes ready.

## When it fails

- **The send throws** (bb restarting, thread gone). The reply gets `delivery=failed` and `delivery.error`, and the notifier acks with `error`. OB hands the match out again after 1 s, doubling to 30 s. On the 5th failure OB gives up and the receipt says `gave up: ...`.
- **The server dies after pulling, before sending.** Nothing acked the match, so OB hands it out again when the 5-minute lease runs out. The next server sends it once.
- **The server dies after sending, before the ack.** Same redelivery, but the reply already carries a final receipt (`started`, `queued`, `steered`, `dispatched`). The notifier acks without sending. A crash between `sending` and the final receipt sends twice: delivery is at least once.
- **Queued sends.** bb queued the message behind a running turn: the receipt is `queued`. When bb dispatches or drops it, the receipt becomes `dispatched` or `cancelled`.

## Send again

A failed receipt shows **Send again** in the UI. It calls `inbox.redeliver`, which routes the reply directly (outside OB's queue) and sends it. A reply whose receipt is already final is not sent again.

## Where to look

- The reply's labels on OB: `delivery`, `delivery.thread`, `delivery.at`, `delivery.error`.
- `GET /watchers/matches` as `bb-tasks` for what is still leased or waiting.
- `server/notify.ts` for `route()` and the notifier; `tests/server/notify.test.ts` and `tests/server/lease.test.ts` for each case above against a real OB.
