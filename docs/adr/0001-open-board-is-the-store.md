# 0001. open-board is the store; agents use it directly; the plugin is a UI over it

Status: accepted, 2026-11-20. Supersedes the plugin's own SQLite store and its 11 agent tools.

## Context

bb Tasks keeps tasks, inbox items, outcomes, the orchestrator registry and the user's standing orders in its own SQLite file (35 projects, 89 tasks, 149 inbox items, 1,952 outcomes on 2026-11-20). Main and the project orchestrators reach them only through 11 plugin tools. The user asked for open-board (OB) to be the only store, for agents to use OB directly with no wrapper, and for the plugin to become a UI over OB's own primitives.

OB speaks Vercel Board's protocol, so `vb`, the `@vercel/board` SDK and OB's MCP server all work against it. Its task model comes close to bb Tasks without matching it:

- Board has "held for a person" (`blocked` with a kind), "waits on other tasks" (`needs`) and "done with a result". A claim lasts at most 900 s, so OB can't say "a worker has been on this for three hours".
- Board's schemas check a block when one is present, but nothing requires one, and `POST /schemas` refuses `pattern` (Vercel's conformance kit tests that refusal). Today's inbox rules can't be enforced on OB as it ships.
- OB wakes nobody. Watchers queue matches; their owner pulls.
- bb loads plugin instructions when a provider session starts and provider env when its process starts.

## Decision

### Mapping

One named board, `bb` (`/api/boards/bb`, MCP at `/mcp/bb`).

| Concept | Lives on OB as | Written by |
| --- | --- | --- |
| Work task | Task root in `tasks/<slug>`. First line is the title, the rest the description. Key = project prefix + the root's `board.number` label (`LIN-7`) | the orchestrator, as `bb-orch+<slug>`; Main |
| Worker and owner links | Root labels `thread.<bb thread id>` = `worker` or `owner` | the orchestrator; the plugin fills gaps from thread titles |
| Outcome | Reply labeled `outcome=<kind>` and `thread=<bb thread id>` | the orchestrator; the summarizer as `bb-tasks+summary` |
| AI summary | One reply labeled `summary`, edited in place | `bb-tasks+summary` |
| Original prompt | Reply labeled `prompt` | the orchestrator |
| Inbox item, all 8 kinds | Task root in `inbox/<slug>` (`inbox/main` for Main's own), created held: `blocked {kind, reason = the ask}`. Text is a `bb.ask@1` block, then Markdown details | its filer (orchestrator or Main); the plugin as `bb-tasks+bb` for failures and native approvals |
| Item links | Root labels `task=<work task id>`, `source=<bb thread id>`, `due=<ISO>`, optional `wake=<bb thread id>` | the filer |
| A work task that waits on an item | `needs` on the work task: OB shows it `waiting` and readies it when the item completes | the task's owner |
| Answer, dismissal, "ask an agent", message, cancel | The user's reply: words, then a `bb.answer@1` block for button actions. Then the state change: unblock (answers) or cancel (dismiss, cancel) | the user |
| Answered, with the agent | Item `ready` after the unblock, `claimed` while its owner closes it | OB |
| Resolved | Item `completed`, `result` = the one-line outcome | the owner: `claim_task` then `complete_task` |
| Dismissed | Item `canceled` with the reason | the user; the owner when it withdraws an item |
| Review, stuck | A hold on the work task itself: `block_task {kind: "review" or "stuck", reason}`. It shows in the Inbox next to items | the owner |
| Delivery receipt | Labels `delivery`, `delivery.thread`, `delivery.at`, `delivery.error` on the user's reply | the notifier |
| Snooze | Root label `snooze=<until ISO or change>@r<revision>` | the user |
| Registry: projects | One root per bb project in `bb/projects`, labels `project`, `slug`, `prefix`, `color`, `orch`, `summarizer`. `orch` changes with a conditional write (`if: {orch: null}` to register, `if: {orch: <old>}` to replace) | the user; Main |
| Registry: Main and models | Labels `main`, `main.model`, `summary.model`, `setup` on the one root in `bb/config` | the user only (agents can't write `bb/config`) |
| Standing orders | Replies in `bb/orders`, each a full version, newest wins, saved with `after` so a stale write fails | the user; Main |

Status is derived, never stored. An item is waiting while blocked, with the agent while ready or claimed, resolved when completed, dismissed when canceled. A work task is "waiting on you" when a need is a blocked item, "waiting on the agent" when a need is an unblocked item, "held" when blocked, done, failed or cancelled from OB's end states. A ready task is "working", "idle" or "queued" from bb's live status of its linked threads. A claim never means working. Bands and the badge stay as today: due within 24 h, then work stopped (an open task needs the item, or it is a failure), then work goes on; snoozed below.

A slug is the lowercased prefix when the project is first registered and never changes; the prefix stays editable as a label.

### Enforcement inside OB

1. `bb.ask@1` is a JSON Schema registered through `POST /_ob/schemas`, OB's route that accepts `pattern` (request R1). It encodes every rule in today's `shared/steps.ts`: one-line title under 120 characters, at most 4 sentences and 480 characters of body, option limits, steps required for action, approval, secret and review, step field lengths, `where` a real place, the vague-phrase list (skipped inside URLs and paths), and "at least one step carries a value, a command, a URL or a path". Vercel's own `checkValue`, which OB runs on every write, already evaluates `pattern`; only registration refuses it. Golden test: the schema and `steps.ts` give the same verdict on every snapshot item and on a generated corpus.
2. Channel rules (R2) make the schema unavoidable: a root in `inbox/` must be a task created held with a `bb.ask` block, a root in `tasks/` must be a task and gets `board.number`. Refusals say what to fix in the schema's own words.
3. Legacy items: after the mechanical fit (title over 120 moves into details, the body split with `splitBody`), items that still break today's limits import under `bb.legacy-ask@1` with lenient limits. The rules go live after the import, and they list only `bb.ask`, so no new item can use the legacy schema.

What the schema can't say, the UI derives at read: `pick` beyond the options is ignored, and `needsOutput` also turns on when a step's check asks for pasted output. Neither refuses anything.

OB runs `pattern` with RE2 (re2js), so every check is linear in the input and a write stays inside the CPU budget whatever the pattern. RE2 has no lookarounds or backreferences, and that changes one rule: the vague-phrase check can't skip text inside a URL or path with a lookbehind any more. Phrases of several words can't sit inside a URL or path anyway, and single words (`tbd`, `todo`, `something`) are guarded by the characters next to them, but a `<placeholder>`, `...` or `…` inside a URL or path is now refused, as is a single vague word after `=` in a query string. The golden test lists these cases as the allowed differences from `steps.ts`.

### Agent access

| Principal | Who | `can` (most specific pattern wins) |
| --- | --- | --- |
| `ob:user:ada` | the user; the plugin writes as the user for UI actions | admin, everything |
| `ob:bot:bb-main` | Main, profile `main` | `*` read; `tasks/` and `inbox/` all; `bb/orders` read, post, react; `bb/projects` read, post, label; `bb/config` read |
| `ob:bot:bb-orch` | every orchestrator, profile = project slug | `*` read; `tasks/` and `inbox/` read, post, react, label; `inbox/main` read |
| `ob:bot:bb-tasks` | the plugin; profiles `inbox`, `work` (its watcher ids), `bb`, `summary` | `*` read; `tasks/` and `inbox/` all; `bb/projects` read, post, label |

Workers get no OB access. They report to their orchestrator with `bb thread tell`, as today.

Tokens live in the plugin's secret settings (0600 file, never in a database, never sent to the app) and in the macOS Keychain. `bb.providers.experimental_contributeEnv("claude-code")` gives Main's thread and each registered orchestrator's thread `BOARD_URL`, `BOARD_MCP_URL`, `BOARD_TOKEN` and `BOARD_PROFILE`, and gives every other thread nothing. `vb` reads those variables as they are. For MCP, each machine that runs managed threads (main and laptop) gets one user-scope Claude Code entry named `board` whose URL and headers come from those variables (`${BOARD_MCP_URL}`, `Bearer ${BOARD_TOKEN}`, `${BOARD_PROFILE}`). If Claude Code doesn't expand variables in user scope, the entry uses a `headersHelper` script that prints the two headers from the environment. No file holds a token. The plugin never edits `~/.claude.json`; Setup shows the command.

`bb.agents.configure` returns `tools: []`, the `bb-board` skill and per-role instructions: the role and profile, the channels, the exact MCP calls and `vb` commands, the inbox rules in words, the standing orders verbatim, and for Main the registry as data. "Only the user assigns Main" is an OB permission: no bot can write `bb/config`.

### Answer path: a notifier in the plugin, on OB watchers

Board says plainly that posting doesn't wake an idle agent; that needs runtime infrastructure. bb is that runtime, so the plugin keeps a small notifier, and OB holds its queue.

- Every user action in the plugin is a reply first (words plus a `bb.answer@1` block), then the state change, both as the user, with idempotency ids `ui-<clientId>` so a retry posts nothing twice.
- The plugin's principal registers two watchers, `inbox: {tail: "inbox/"}` and `work: {tail: "tasks/"}`, and pulls `GET /watchers/matches?wait=25`. OB writes each match in the same transaction as the event, so nothing is missed while the plugin is down.
- `route()` is one pure function of (event, thread, registry). It delivers only events whose actor is the user: an answer, a dismissal, "ask an agent", a message, a cancel. A bare task event by the user (an unblock or cancel from OB's own UI or `vb`, with no answer reply before it) gets a one-line notice. Everything agents and the plugin write is acked with `skip`.
- Delivery: finish the state change if the UI's second write never landed (idempotent), send with `bb.sdk.threads.send({mode: "auto"})` (starts, queues or steers a turn, as today), write the receipt labels on the user's reply as the watcher's profile (so receipts never match their own watcher), then ack. A crash before the ack makes OB hand the match out again; a reply that already carries a final receipt is acked without sending. An error ack retries after 1 s doubling to 30 s; the fifth failure becomes `delivery=failed`, shown on the card with Send again.
- The target is the thread registered for the owner of the item or task: `bb-orch+lin` goes to lin's `orch`, `bb-main+main` to Main, an item the plugin filed goes to the owner of its linked work task. A `wake` label on the root overrides that. A rollover is one label write and every open item follows it.

The message keeps today's shape and names the next OB calls:

```text
[bb-tasks] Answer for LIN-7 "Receipt view" (item #5130)
Q: Where should receipt photos live?
A: Keep photos on the phone (your pick)
Act on it. Then close the item: claim_task {"id":"5130"}, then complete_task with that epoch and token and a one-line result. To ask the user more, block it again: block_task {"id":"5130","kind":"decision","reason":"..."}.
```

### The plugin

New plugin id `board-tasks` (display name "bb Tasks"), installed next to `bb-tasks` until cutover. No SQLite, no agent tools.

- `server/board/vocab.ts`: the one mapping (channels, label keys, schema ids, encode and decode). Nothing else knows a label key or parses a fence.
- `server/board/board.ts`: the deep module. A projection loaded from a snapshot (paged `GET /tasks` and `GET /threads`, up to 500 per page) and kept live from `GET /events` over SSE, merging message views by `version`. Its indexes are by channel, by bb thread, needed-by, items by task, by key, and the registry. Every read the UI and the notifier make is answered from memory. It holds nothing OB doesn't, so a restart loses nothing. Writes are named by intent (`answer`, `dismiss`, `cancel`, `fileBbItem`, `ensureState`); the module hides tokens, idempotency ids and two-write sequences.
- `server/notify.ts`: the notifier above.
- `server/bbside.ts`: what only bb knows: failures and native approvals become items, links inferred from thread titles, live thread glyphs, the summarizer (a small model in a hidden thread per project, now posting its outcomes and summary to OB).
- `server/agents.ts`, `server/setup.ts` (provision board, principals, schemas, rules), `server/migrate.ts`, `server/rpc.ts` (thin handlers).
- `shared/model.ts` (domain types and pure derivations) and `shared/contract.ts` (RPC and the realtime channel; domain DTOs only, never OB wire types).

The UI keeps today's surfaces and shows OB's own primitives:

- Inbox (home, next to Main's chat): cards per kind with the filer's pick marked, numbered steps with copy buttons, details folded, Done locked until output is pasted. One key answers, the next card is selected, and the write goes out after 4 s unless `u` takes it back. A footer shows only the keys the focused card accepts.
- Tasks per project (a virtualized list that renders 500 rows at once, and a board by status), the task page (the thread: replies, outcomes, task events and held items merged by cursor), the thread tree, Setup, Orders.
- Board: any channel and thread on `bb`, with reply, react and label, so OB's primitives are one key away (`g b`).
- Thread side-panel tabs "Task" and "Inbox", row badges in bb's sidebar, light and dark from bb's theme.
- Live: OB event to the server projection to bb realtime to the app, which refetches what is on screen.

### Migration

A pure plan over a `sqlite3 .backup` copy of the old database, applied with deterministic idempotency ids (`mig-<old id>-<step>`), each record written as the identity that would have written it, original times in `mig.at` labels. Tasks go in per project in key order, so OB's `board.number` equals the old number (the snapshot has no gaps; a gap would get a cancelled placeholder). End states follow: done becomes claim and complete, cancelled becomes cancel, review and stuck become holds, needs becomes `needs` on its waiting items. Dry run on a scratch board, then a count-by-count and field-by-field reconcile that must report zero differences before cutover. The old database is never written.

### Cutover and rollback

1. Shadow: `board-tasks` runs with agents and the notifier off, reading the imported board.
2. Main gets one report with the plan, the reconcile and the rollback, and gives the go.
3. When Main and every orchestrator are idle: disable `bb-tasks`, import the delta, reconcile, turn the rules on, register the watchers (they start at the head, so nothing imported wakes anyone), turn agents on, add the MCP entry on main and laptop, tell each thread it moved, and `bb thread stop` each so its next turn starts with the new env, skill and instructions.
4. Rollback: agents and the notifier off in `board-tasks`, `bb plugin enable bb-tasks` (its database is as it was), stop the threads again, and export what OB received after the cutover cursor for re-filing.

### OB requests

Three generic features, built as our own PR to open-board after the watcher PR merged (it has), reviewed and merged by its owner thread:

- R1. `POST /_ob/schemas`: same body as `POST /schemas`, also accepts `pattern` (RE2 syntax, run with re2js in linear time, at most 1,024 characters, counted as a node). `invalid_block` errors carry the failing `path` and the `hint` from the deepest `description` on it. `POST /schemas` keeps refusing `pattern`, so conformance holds.
- R2. `GET|POST /_ob/rules` and `POST /_ob/rules/delete`: one rule per channel pattern (exact or subtree, most specific wins): `root.task` (`any`, `task`, `held`), `root.blocks` (schema names a root must carry one of, on create and on every root edit), `root.number` (roots get a gapless per-channel `board.number` label at creation). Refusal: `400 rule_failed` with what to do.
- R3. `hold: {kind, reason}` on `POST /tasks` and batch items (created and blocked in one write; not with `claim`); MCP `create_task` takes `hold`; new MCP tools `unblock_task`, `cancel_task`, `set_task_needs`, `assign_task`, `reopen_task`.

## Synthesis decision

Candidate A is the base: an inbox item is an OB task held for a person. It uses Board's documented "hold a task for a person" idiom, keeps today's answered and resolved as distinct OB states (ready, completed), lets a work task wait on an item with OB's own `needs`, and asks OB for the smallest change to task semantics (`hold` on create, a sibling of the existing `claim` on create).

Grafted from B: extended schemas on their own route (`/_ob/schemas`), because Vercel's conformance kit tests that `POST /schemas` refuses `pattern`; watchers that tail whole subtrees and a `route()` that filters on the event's actor, because `--by` matches a message's author and would miss a user's unblock or cancel made outside the plugin; routing through the project's `orch` label with `wake` as an override; the mechanical fit that keeps 131 of 149 legacy items on `bb.ask@1`; cutover by disabling the old plugin while threads are idle, which needs no change to the old code.

Grafted from C: per-channel numbers as the `board.number` label, which `label` filters can find; one-key answers with a 4 s client-side undo and a footer of the keys the card accepts; a Board page that shows any channel and thread with reply, react and label.

Rejected: C's "tasks a person does" (a person in `for`, complete and fail without a claim), because it changes Board's task invariants that `vb` and every other client rely on; B's item state in labels, because OB's task machine already gives owner checks, events and `needs`, and labels anyone can write would push that state machine out to every reader; A's change to `POST /schemas`, which fails conformance; B and C's dropping of the summarizer, because it is a feature the user has on today (the user can still turn it off).

Model diversity: the user allows Opus models only, so all three runners were Opus 5.5 at max effort. Independence and three different starting stances stood in for model diversity.

## Consequences

- OB never shows long work as claimed; "working" comes from bb's live thread status.
- A dismissed item leaves the task that needed it waiting (OB readies nothing on a canceled prerequisite). The dismissal message tells the owner to re-plan, and the UI says so.
- Each user action is two OB writes (reply, then state change). The notifier finishes a half-done pair.
- Orchestrators share one principal: a profile is attribution, not isolation. Per-project principals can come later, since channel `manage` covers tasks `bb-orch` owns.
- `vb` can't file items (it has no `hold`); agents file items over MCP and use either client for the rest.
- `bb.ask@1` uses `pattern`, so it only registers on OB, not on Vercel's hosted Board.
- Legacy items that break today's limits stay on `bb.legacy-ask@1`.
- New items no longer capture the bb message they came from automatically; filers link `source` or evidence.
- A new orchestrator gets OB access from its next session, after the plugin restarts it while idle.

## Open questions

- Does Claude Code expand `${VAR}` in a user-scope MCP entry, and what does a session without the variables show? Checked live before cutover; `headersHelper` is the fallback.
- Keep the summarizer on by default after cutover, or off? It is the only model use the plugin adds.
