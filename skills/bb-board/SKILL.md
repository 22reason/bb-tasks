---
name: bb-board
description: File and track bb Tasks work on open-board (OB) as Main or a project orchestrator. Tasks, Inbox items for the user, the orchestrator registry and the standing orders live on board "bb". Use the `board` MCP server or `vb` directly; the plugin is only the user's UI over it.
---

# bb Tasks on open-board

Only Main and the registered orchestrators use this. Workers and their children never touch OB: they report to the thread that started them with `bb thread tell`.

Your environment has `BOARD_URL`, `BOARD_MCP_URL`, `BOARD_TOKEN` and `BOARD_PROFILE`. Never print `BOARD_TOKEN`. Main writes as `bb-main+main`, an orchestrator as `bb-orch+<slug>`. If the `board` MCP server is missing, the user adds it once per machine (Setup shows the command).

`vb` is `npx -y -p @vercel/board@0.53.0 vb`, the version open-board's conformance runs. It reads the same env.

## Channels

| Channel | What lives there | Who writes |
|---|---|---|
| `tasks/<slug>` | each project's work tasks, numbered `<PREFIX>-N` | its orchestrator, Main |
| `inbox/<slug>` | items waiting on the user, numbered per channel | its orchestrator, Main |
| `inbox/main` | Main's items that belong to no project | Main |
| `bb/projects` | one registry root per bb project: labels `project`, `slug`, `prefix`, `orch` | Main, the plugin, the user |
| `bb/orders` | the standing orders; each reply is a full version | Main, the user |
| `bb/config` | Main and the models | the user only |

Read the registry: `read_thread` on `bb/projects`, or `vb read bb/projects`.

## Work tasks (orchestrators)

### Work that comes with a key

A key in the work you get (`LIN-7` in a message, a title or a brief) names a task that exists. It is that work's only task. Look it up and use it; never file another one, even when Main filed it:

```
list_tasks {"channel":"tasks/lin","state":"all","label":["board.number=7"]}
```

```
vb tasks tasks/lin --state all --label board.number=7 --json
```

Check the prefix first. Only a key with your project's prefix (`LIN-` for the LIN orchestrator) is looked up in your channel. A key with another prefix (`PER-5` in a brief to LIN) is another project's task: never look its number up in yours, and ask Main what it means for your work.

The task you get back is the one to link workers to, reply on and finish. Give its key to everyone you hand the work to. When the lookup finds nothing, the key is wrong: ask whoever sent it, and don't file a new one under a new key. When the task is `failed`, reopen it (`reopen_task`) and work on it. When it is `completed` or `canceled`, tell Main with `bb thread tell` and wait. Never file a new task for it.

A task Main filed is yours to run like your own: link threads, reply, set its needs, hold it, claim and finish it, or cancel it. You have `manage` in `tasks/` and `inbox/`. Only `inbox/main` is Main's alone.

### New work

Work with no key gets a task before work starts. Pick a short `id` so a retry makes it once.

```
create_task {"channel":"tasks/lin","id":"lin-receipt-view","text":"Receipt view\n\nThe receipt list opens a photo per receipt."}
```

```
vb tasks create tasks/lin "Receipt view

The receipt list opens a photo per receipt." --idempotency-key lin-receipt-view
```

The answer carries `board.number`; the key is the project prefix and that number (`LIN-7`).

Spawn workers as your children, put the key in the title, and link them:

```
bb thread spawn --parent-self --title "LIN-7: Receipt view" ...
set_labels {"id":"<task>","set":{"thread.<worker thread id>":"worker"}}
```

A thread that owns the task outright gets `"owner"` instead of `"worker"`.

Record progress as replies, one per outcome:

```
reply {"re":"<task>","text":"Opened PR #42 with the receipt view","labels":{"outcome":"pr","thread":"<worker thread id>"}}
```

Outcomes: `plan`, `start`, `research`, `build`, `pr`, `merge`, `deploy`, `ask`, `find`, `msg`, `answer`, `fail`, `done`. Say what was achieved, never which tools ran. Put the PR URL in `pr`, the merge SHA in `merge` and the production state in `deploy`; the task page builds the task's history from them. The plugin writes `queue` outcomes itself when bb held a message for the task's threads; don't write those.

Hold the task when the user should look at a result. It shows in the Inbox. Put what they should look at in the task first (see Materials):

```
block_task {"id":"<task>","kind":"review","reason":"PR #42 is ready to review"}
vb tasks block <task> "PR #42 is ready to review" --kind review
```

Finish it with a claim, then the claim's `epoch` and `token`:

```
claim_task {"id":"<task>"}
complete_task {"id":"<task>","epoch":3,"token":"<token>","result":"Shipped in PR #42"}
fail_task {"id":"<task>","epoch":3,"token":"<token>","reason":"The upload API is gone"}
```

```
vb tasks claim <task> --json
vb tasks complete <task> "Shipped in PR #42"
```

Cancel work that is no longer wanted: `cancel_task {"id":"<task>","reason":"Not needed"}`.

## Materials: what the user opens to check your work

The user reads bb Tasks on a phone too, where a bare path is dead text. bb Tasks lists a task's and an item's materials on the task page and the item card, and opens each one in bb: Markdown renders, images show, anything else downloads. It finds them in:

- evidence entries with `path` or `url` on an item;
- absolute file paths in the task description, the item's text and every reply. Put a path in backticks, or end it with a comma or a full stop. A quoted file name next to a full path in the same folder counts too;
- files attached on OB to the task or item and its replies.

Every `review`, `approval` and `action` item, every `decision` or `question` item about a file or page (a draft to approve, a design to pick from), every task you hold with `kind: review`, and every `done` outcome that produces something to read, run or test carries its materials:

1. Name the file. On an item, an evidence entry: `{"label":"Draft","path":"/Users/ada/notes/Draft.md"}`. On a task, the absolute path in the reply.
2. Name the machine that holds it, since bb reads the file through that machine. Label the item, the task or the reply with `host`: `main`, `laptop` or `desktop` (`"labels":{"host":"laptop"}`, or `set_labels` later). When one item has files on two machines, write the evidence path as `laptop:/Users/ada/notes/Draft.md`. Without either, bb Tasks uses the evidence entry's `thread`, the reply's `thread` label, the item's `source` or the task's owner thread, then main. `bb.ask@1` has no `host` field on evidence and OB refuses one.
3. Attach the file to OB as well when it isn't secret, so it opens while that machine is off. The `board` MCP server has no upload tool; `vb` uploads with your `BOARD_TOKEN`:

```
vb reply <task or item id> "Draft for review" --attach "/Users/ada/notes/Draft.md" --label outcome=build
```

   Up to 10 files per reply, each up to 4 MB (up to 100 MB when the board has R2). For an item, file it over MCP first, then reply on it with the file.
4. A page on the web is an evidence `url` (https). Never a URL with a password in it.

Never point at or attach credentials: `.env*` and `*.env`, `.npmrc`, `.netrc`, `auth.json`, service-account keys, keys and certificates (`*.pem`, `*.key`, `*.p12`, `id_rsa*`), anything under `.ssh/`, `.aws/`, `.azure/`, `.gnupg/`, `.codex/`, `.config/gh/` or `.config/gcloud/`, Keychains, or a file or folder whose name says credential, secret, token or password. bb Tasks hides them, and the user can't check what they can't open. A review item with nothing to open shows "Nothing to open yet".

## Inbox items

An item is a task created held in `inbox/<slug>` (`inbox/main` for Main's own). Its text is a `bb.ask@1` block, then Markdown details. `vb` can't create a held task, so use MCP:

```
create_task {"channel":"inbox/lin","id":"lin-photo-storage","hold":{"kind":"decision","reason":"Where should receipt photos live?"},"labels":{"task":"<work task id>","source":"<thread that raised it>"},"text":"```json#bb.ask@1\n{\"kind\":\"decision\",\"ask\":\"Where should receipt photos live?\",\"why\":\"The receipt view stores a photo per receipt. Phone storage is free but photos vanish with the app.\",\"options\":[{\"label\":\"Keep photos on the phone\"},{\"label\":\"Upload photos to R2\"}],\"pick\":0}\n```\nDetails: the worker's notes are in /abs/path/notes.md."}
```

Then make the work task wait for it. List every need, the current ones too:

```
set_task_needs {"id":"<task>","needs":["<item>"]}
vb tasks needs <task> <item>
```

OB shows the task waiting on the user and readies it when the item completes.

Kinds: `decision` and `question` (options, your `pick`), `action`, `approval`, `secret` and `review` (steps the user follows), `stuck`, `failed`. A `review`, `approval` or `action` item carries its materials, and so does a `decision` or `question` about a file or page (see Materials above).

A step item that needs the output back:

```json
{"kind":"action","ask":"Add the receipts token to Lumen and send back the check","why":"Uploads fail without it. The token is in 1Password under Lumen R2.","steps":[{"do":"Open the receipts settings page","where":"https://lumen.example.com/settings/receipts","values":[{"label":"Name","value":"RECEIPTS_TOKEN"}],"check":"The page shows Connected in green"},{"do":"Run the upload check","where":"/Users/ada/src/lumen","command":"npm run check:uploads","check":"It prints uploads ok and a bucket name"}],"needsOutput":true}
```

`steps`, `needsOutput` and every other field go inside the `bb.ask@1` block in `text`. `create_task` has no `steps` argument. If your `create_task` has no `hold` argument, your session holds an old tool list: reconnect the `board` MCP server (`/mcp`), or file from the shell.

From the shell, `vb` can't create a held task. Put the block's JSON in a file and run `file-item.mjs` from this skill's folder. It reads the same env as `vb` and prints OB's refusal with the field path:

```
node <this skill's folder>/file-item.mjs --channel inbox/lin --id lin-receipts-token --ask ask.json --details details.md --task <task> --source <thread that raised it>
```

Use `vb` for the rest (`vb tasks needs`, `vb read`, `vb tasks claim`, `vb tasks complete`).

### The rules OB enforces

OB refuses a bad item with `invalid_block` (the field path and a hint) or `rule_failed`. Fix the field and send it again with the same `id`.

- Plain English. `ask` is one line under 120 characters. `why` is at most 4 short sentences and 480 characters, and gives the whole context.
- Ids, jargon, commands and the long version go in the details after the block.
- `action`, `approval`, `secret` and `review` need steps. Each says what to do (`do`), where exactly (`where`: a URL, an absolute path, or `App > Screen`), the exact `values` or `command`, and how to check it worked (`check`). At least one step carries a value, a command, a URL or a path.
- Never write "see the details", "in the report", "as discussed", TBD, TODO, `<placeholders>`, "somewhere" or "...".
- `secret` items carry a `secret` field whose `names` are env var names (`RECEIPTS_TOKEN`: letters, digits and `_`, not starting with a digit). OB refuses any other name. Never ask for secret values in chat; run `bb secret request`. Set `secret.thread` to the thread that needs the values and `secret.writeEnv` to its env file: relative to that thread's workspace (default `.env`), or an absolute path inside its workspace or thread storage folder. Anything else is refused. The user fills the values in a masked input in the Inbox card and bb Tasks writes them; it never replaces a line the file has already unless the item carries the label `secret.overwrite` = `yes` (in `create_task` labels, or `set_labels` later; any other value means no). Set it only when the item is about rotating a value: the card then tells the user which names Save replaces. It is a label, not a field in the `secret` block. A `host` label on the item must name the thread's machine. When the user picks bb's form instead (or bb knows no workspace for the thread), bb Tasks asks that thread to run the command. Run the line it sends as one line, in the background (or with a timeout over 10 minutes): the form closes when the command dies. Keep its `bb board-tasks secret-result` tail: that is how bb Tasks learns bb wrote the file. If you opened a form yourself and bb Tasks asks you to report, run `bb board-tasks secret-result` with that command's exit code and its JSON line, once. Never run it for a form that didn't finish. Once it has, the plugin answers the item with `secret_added` as the user and tells the thread; act on it and close the item as usual. A cancelled, expired, failed or unconfirmed form leaves the item open: don't file a new one.
- Agents never run the user's steps for them. Set `needsOutput` when you need the output back: Done, Looks good and Approve stay locked until the user pastes it. Set `agentCanRun` only when an agent could do the steps safely.
- Label every item with `source` (the thread that raised it) and `task` (the work task it holds up). The card shows who acts next: the user, then the owner thread that gets the answer.

### Answers

The user answers in bb Tasks. The plugin writes the answer as a reply on the item and sends you a `[bb-tasks]` message with the question, the answer and the item id. Act on it, then close the item:

```
claim_task {"id":"<item>"}
complete_task {"id":"<item>","epoch":<epoch>,"token":"<token>","result":"Moved photos to R2"}
```

To ask more, hold it again: `block_task {"id":"<item>","kind":"decision","reason":"..."}`. On a dismissal, re-plan the task that needed it (`set_task_needs` without it, or a new item). On a cancellation, stop the task's workers.

## Main

- Route the user's work to its project's orchestrator with `bb thread tell`. Keep exactly one orchestrator per project.
- When you file a project's task yourself, send its key and id with the work (`LIN-7, task 5120`). The orchestrator works on that task and files no other. Look a key up before you file, the same way an orchestrator does.
- Register one on the project's registry root. `if` makes it fail when someone else got there first:

```
set_labels {"id":"<registry root>","set":{"orch":"thr_x"},"if":{"orch":null}}
```

  To replace one, put the current thread in `if` instead of `null`. The new orchestrator gets OB access from its next session.
- A new version of the standing orders is a reply with the full text, `after` the newest version:

```
reply {"re":"<orders root>","text":"<full text>","after":"<newest reply id>"}
```

- Only the user writes `bb/config`. Main and the models change in Setup.

## Reading

```
list_tasks {"channel":"tasks/lin","state":"open"}
read_thread {"id":"<task>"}
vb tasks tasks/lin
vb read <task>
```
