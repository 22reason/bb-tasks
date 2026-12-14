# bb Tasks

A bb plugin for running your work through one Main orchestrator thread. It shows what waits on you, what is blocked and what failed, across every project, and sends your answers to the right orchestrator with the task attached.

- **Home**: bb's own chat with your Main thread, next to the Inbox.
- **Inbox**: everything waiting on you. Pending items first (due soon, work stopped, work goes on), then snoozed ones, then what you just answered with what happened next. One click answers most items.
- **Tasks**: per project list and board, a task page with a plain description, the original prompt, an AI progress summary, a timeline of outcomes and a chat box to the task's orchestrator.
- **Threads**: the tree. Main on top, one orchestrator per project under it, their workers under them.
- **Side panel**: a Task tab and an Inbox tab on every thread.

## Install

bb Tasks keeps its data on an [open-board](https://github.com/22reason/open-board) instance. Deploy one first (Cloudflare Workers, free plan) and mint tokens for the plugin, Main and the orchestrators.

From bb's marketplace, or from the repository:

```sh
bb plugin install git:https://github.com/22reason/bb-tasks.git
```

From a checkout of this folder:

```sh
npm install
bb plugin install . --yes
```

bb builds it on install. No bb restart needed. Open **Tasks** in the rail.

## First run

1. **Pick Main.** Setup lists your threads with a suggestion on top: a top-level thread named Main, else the one with the most children. Pick yours, or start a new Main with a model you choose. The plugin never picks Main for you.
2. **Main's model.** Pick it in Setup. It applies on Main's next turn. Switching provider means starting a new Main.
3. **Project orchestrators.** Register the thread that already runs each project, or let Main create one. One per project, under Main.
4. **Standing orders.** Tell Main in chat which models to use for what ("opus 5.5 medium for orchestrators, sol 6.1 max for well-defined tasks"). Main saves them; you can edit them in Setup. Every orchestrator gets them.
5. **Summaries.** Pick a small model for progress summaries, or turn them off. They run in one hidden thread per project on your subscription. No API calls.

When Main rolls over to a new thread, Home shows a banner offering the successor. Nothing changes until you click.

## How work flows

- Main keeps one orchestrator per project and routes your work to it.
- Orchestrators file tasks (`task_file`), spawn workers (`task_spawn`), record outcomes (`task_update`) and file anything that needs you (`inbox_add`, with options and their pick).
- Inbox items read in plain English: a short title, a few sentences of context, and numbered steps when you have to do something (where, the exact values or command with copy buttons, how to check it worked). Ids, commands and the long version sit under Details, collapsed. The plugin rejects items that don't follow this.
- Steps are yours to do. The button reads Done and says agents won't run them. Done on a row opens the steps first. When the agent needs a command's output, Done, Looks good and Approve stay locked until you paste it, in the card and in the RPC. "Ask an agent to do it" shows only when the filer said an agent can do the steps; it sends the item back to that agent.
- Each card says who acts next: you while it waits, then the owner thread that gets your answer.
- Your answer goes to the orchestrator as a message with the task key, the inbox id and the thread it is about. The orchestrator acts and closes the item with `inbox_resolve`, and the Inbox shows what happened.
- Failed threads and bb approvals on managed threads land in the Inbox on their own.
- When bb holds a message for Main, an orchestrator or a task's thread, the task page, the thread tree, the thread's Task tab and bb's sidebar rows show why (host full with N of M and the host, or busy turn), when bb queued it and how long it has waited, until bb dispatches it. A wait over 10 s on a full host or a busy turn then becomes a `queue` outcome on the task, and the task page's History lists it next to child start, PR, merge, deploy and the final report.
- "Fill in secrets" opens a masked input in the item's card: one password box per declared name, a 10 minute countdown from the click, Cancel and Save. The values go from the card to the plugin's server and straight into the item's env file on the requesting thread's machine, mode 600; OB, logs, messages and the URL never see them. bb Tasks writes only the item's names, only inside the thread's workspace or storage folder, never through a symlink, and replaces an existing line only when the item carries the label `secret.overwrite` = `yes`, and then the card says which names Save replaces. It counts the write once bb's sha256 of the written file matches the content it built, then answers the item and tells the thread one line with names and the path. Each click opens a single-use session; see [docs/secret-input.md](docs/secret-input.md) for the flow and the threat model.
- "Use bb's form in the thread" is the fallback, and the input falls back to it on its own when bb knows no workspace for the thread. It asks the thread that needs the credentials to open bb's secure secret form, or reuses the one already open. The item shows where the form stands: asking the thread, open with the time left, submitted, written, or closed or failed and why. "Open the form" goes to that thread. A submitted form isn't done: bb writes the file after that, and the write can fail. The line the thread runs ends with `bb board-tasks secret-result`, which passes bb's exit code and its `--json` line (names and a path, or an error code). bb Tasks takes a success only for a form bb shows as submitted, with that line's names and path. Only then does the item record the names, path and machine, answer itself and tell the thread. For a form bb Tasks didn't open (the thread's own, or one reused), it asks the thread once after the submit to report the same way. A closed, expired or failed form, or no word after the submit (2 minutes for bb Tasks' own line, 15 for any other form), leaves the item open to try again.

Agents get the tools and instructions when their session starts. Assigning Main or an orchestrator in the plugin releases that thread's idle runtime so its next turn picks them up.

`bb bb-tasks status`, `bb bb-tasks inbox list`, `bb bb-tasks task show KEY` and `bb bb-tasks tree` read the same data from a terminal.

## Develop

```sh
npm install
npm run typecheck
npm test
bb plugin build && bb plugin reload bb-tasks
```

- `shared/contract.ts`: the RPC contract and DTOs, the one source of truth between server and app.
- `server/`: a UI over open-board. `server/board/` holds the OB client, the vocabulary and the projection; `notify.ts` delivers answers through OB watchers; `agents.ts` hands Main and orchestrators OB env, instructions and the skill; `migrate.ts` imports the old SQLite store. No store of its own.
- `tests/`: unit tests, and server tests against a local open-board that `tests/server/ob.setup.ts` starts with `wrangler dev` from `OB_DIR` (default `../open-board`, with its `node_modules`). `npm run typecheck` covers the server, `shared/` and the tests.
- `app/`, `components/`, `hooks/`: the UI. Direction A tokens from the design, light and dark from bb's theme.
- `skills/bb-board/SKILL.md`: the MCP calls and `vb` commands Main and orchestrators use on OB. `docs/answer-path.md`: what happens to an answer, and when it fails.

Row badges in bb's sidebar need bb's `threadRowMetadata` experiment and Organize > Rows > Metadata.
