## What you get

An Inbox of everything that waits on you across bb projects: decisions, approvals, steps you have to do and failed threads, with items due soon on top. One click answers most items. The answer goes to the orchestrator that asked, with the task key attached, and the card then shows what happened next.

Tasks per project, as a list and a board. A task page has the original prompt, a progress summary and a timeline of outcomes. Threads shows Main, one orchestrator per project and their workers as a tree. Every thread gets a Task tab and an Inbox tab in its side panel.

## How it works

Pick a Main thread in Setup and register one orchestrator per project. Main and the orchestrators file tasks and Inbox items on an open-board instance over MCP or the `vb` CLI. The plugin is a UI over that board and delivers your answers to the right thread through board watchers.

Inbox items follow a plain-English format: a short title, a few sentences of context and numbered steps with copy buttons. The board refuses items that don't.

When an item asks for credentials, a masked input in the card writes them straight into the requesting thread's env file, mode 600. The board, logs and messages never see the values.

## Requirements

- bb 0.50 or later.
- A running open-board (https://github.com/22reason/open-board). It deploys to Cloudflare Workers and fits the free plan. The plugin, Main and the orchestrators each need a board token.
- Progress summaries are optional. They run on a small model from your own subscription, in one hidden thread per project, with no API calls.
