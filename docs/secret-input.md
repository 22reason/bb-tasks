# Secret input in the Inbox card (PER-9)

Fill in secrets on a `secret` item opens masked inputs inside the Inbox card. The values go from
the card to the plugin's server, and from there into the item's env file on the requesting
thread's machine. Nothing else sees them. bb's own form in the thread (`bb secret request`, PR #11)
stays as the fallback.

## Where values go

```
card state (React useState, one component)
  -> bb plugin RPC inbox.saveSecretInput (HTTPS / websocket to the bb server)
  -> plugin server, in memory for one call
  -> bb.sdk.files.write -> bb server -> host daemon on the thread's machine
  -> <env file>, mode 600, temp file + rename
```

Values never go into OB (items, labels, replies, attachments), the plugin's logs, a thread
message, a URL, argv, router state, localStorage or a realtime signal. OB keeps names, the
path, the machine, the state and times, as in #11 (`secret.*` labels).

bb itself: plugin RPC inputs aren't logged; a handler error's message is (`[plugin:id] rpc X
failed: <message>`) and becomes the plugin's status line. So every error this path raises is a
fixed sentence that names variables and paths only, and expected refusals use
`experimental_PluginRpcRefusal`, which bb doesn't log. The host daemon logs a command's type,
never its payload. The persistence probe in the PR checks this against the live bb.

## Types

`shared/model.ts`

- `Item.secretOverwrite`: the root label `secret.overwrite` is exactly `yes` (see Overwrite below).
- `SecretForm.via`: `"thread"` (bb's form in the thread) or `"inbox"` (this input). The dormant
  `NativeSecretForms` meaning of `"inbox"` goes away.
- `SecretInputSession` (RPC output only): `{ nonce, expiresAt, expiresInMs, names, path, machine,
  overwrite, replaces }`.

`server/secret-file.ts` (pure, plus a thin SDK wrapper)

- `SecretTarget`: `{ thread, hostId, machine, path, root }`. `root` is the workspace or the
  thread's storage folder, whichever holds `path`; it's the `rootPath` of every read and write.
- `resolveTarget(writeEnv, workspace, storage)`: relative paths join the workspace (default
  `.env`); absolute paths must sit inside the workspace or the storage folder. Any `..` segment,
  NUL, or a path that names a root itself is refused.
- `probe(sdk, target)`: `regular | missing | symlink | other`, without reading content first.
  bb's SDK has no lstat. `files.list` with `followRootSymlink: false` lstat's its path: it
  refuses a symlink ("must not be a symlink"), refuses a file ("is not a directory") and lists a
  directory or nothing. A `files.read` then tells a regular file from a FIFO, a directory from a
  missing path. Checked against bb 0.50.1's daemon.

`server/dotenv.ts` (pure)

- `assigned(content, names)`: the declared names that already have a line.
- `reconcile(content, values)`: replaces those lines in place and appends the rest. Every other
  line stays byte for byte with its own ending, and an appended line takes the file's ending
  (its last line's). It refuses duplicate assignments and multi-line quoted values.
- Fail-safe name match: a declared name counts as set wherever `NAME=` or `NAME:` (optionally
  `NAME'=` or `NAME"=`) appears in the file with no letter, digit or `_` glued before it, values
  and comments included: `X=1 A=old`, `X=1; A=old`, `declare A=old`, `\x1fA=old`, quoted keys,
  a value that holds `A=`. Over-refusing is fine. Without the overwrite label that refuses; with
  it, bb Tasks replaces only one plain `NAME=value` line that is the file's only mention of the
  name, and refuses anything else. It never appends a second line for a name a reader might take.

`shared/dotenv-encode.ts` (pure, used by the server and by the card before Save)

What node dotenv with dotenv-expand (Vite: dotenv 17 + dotenv-expand 13; Next.js: dotenv 16.3.1 +
dotenv-expand 10), python-dotenv and bash `set -a; . file` read back must equal what the user
typed, byte for byte:

| Form | Used for | Why the limits |
| --- | --- | --- |
| `'value'` | no `'`, no `\\`, not ending in `\` | bash reads it literally; python-dotenv decodes `\\` and `\'` in single quotes; a trailing `\` escapes the closing quote |
| `"value"` | has `'`, but no `"`, `\`, `$` or `` ` `` | bash expands `$` and `` ` `` there; python-dotenv decodes `\` escapes |
| refused | `$` followed by a letter, digit, `_` or `{`; `\$` anywhere; line breaks and other line or record separators (`\r`, `\v`, `\f`, `\x1c`-`\x1f`, `\x85`, U+2028, U+2029); NUL; anything that fits neither form | dotenv-expand expands `$NAME` even in single quotes and drops the `\` of `\$`, python-dotenv expands `${NAME}`; some reader splits lines at a separator |

A refused value gets a fixed sentence that names the field and points to bb's form in the thread.
The card checks the same rules before Save, so a refused value doesn't spend the session.
`tests/unit/dotenv-readers.test.ts` runs curated and 400 fuzzed dummy values through all of these
readers (python-dotenv when `PYTHON_DOTENV` names a python that has it).

## RPCs

| RPC | Input | Does |
| --- | --- | --- |
| `inbox.openSecretInput` | `{ id }` | Checks the item, resolves the target, probes the file, opens a session. Returns `{ via: "inbox", form, session }`, or `{ via: "thread", form }` when the input can't work there (the thread has no workspace) and the thread route ran instead. |
| `inbox.saveSecretInput` | `{ id, nonce, values }` | Uses up the session, writes, confirms, answers the item. Returns `{ form }`. |
| `inbox.cancelSecretInput` | `{ id, nonce }` | Ends the session. The item stays waiting, Fill in secrets works again. |
| `inbox.requestSecret` | `{ id }` | The #11 route, now the fallback: bb's form in the thread. |

`values` is `Record<string, string>` with at most 30 keys and 16 KB per value. The schema only
checks shapes, so a validation issue never quotes a value.

## Flow

1. Click Fill in secrets: the card opens its secret box, and the box mounts `SecretInput`, which
   calls `openSecretInput`. The 10 minutes start here, on the server.
2. `open` checks, all from the OB item and bb:
   - the item is a waiting `secret` item;
   - the thread is `secret.thread`, else the thread that filed it;
   - its environment gives the workspace and the machine; `threads.storageLocation` gives its
     storage folder;
   - a `host` label naming another machine refuses;
   - the path passes `resolveTarget`;
   - the file is regular or missing (a missing file needs its folder);
   - without the `secret.overwrite=yes` label, none of the names has a line yet. This reads the file once and keeps
     only the names.
   It stores the session in memory under `sha256(nonce)`, replacing any older one for the item,
   labels the item `waiting` with `via: inbox`, the expiry, path, machine and names, and arms a
   timer at the expiry.
3. Save: `saveSecretInput` looks the session up by `sha256(nonce)` and deletes it before
   anything else, so a nonce works once. Then it checks the session's item is this one and
   still waiting, the session hasn't expired, and the item's names, path, thread and overwrite
   label are still the session's. The keys of `values` must be exactly the item's names, each
   non-empty, one line, no NUL.
4. Write: probe again (still regular or missing), read the content and sha, check the overwrite
   rule again, `reconcile`, then `files.write({ rootPath, mode: 0o600, expectedSha256: sha |
   null, createParents: false })`. A conflict reads as failed: nothing written.
5. Confirm: the daemon returns the written file's sha256. It must equal `sha256(content)` the
   plugin built, and that content holds a line for every name. Nothing is read back. The content
   and the values go out of scope at the end of the call.
6. `finish` from #11: labels `written` (names, path, machine, time), the user's `secret_added`
   answer, one line to the thread with names and path.
7. Cancel, unmount, expiry: the session goes; the item's labels say cancelled or expired; Fill
   in secrets opens a new one.

The card keeps values in `SecretInput`'s `useState` only, and clears them on save, cancel,
expiry and unmount. The nonce lives in the same component. Inputs are `type=password`,
`autocomplete=off`, with the countdown and Cancel and Save.

## Threat model

Assets: the values; the integrity of the env file and its neighbors; the item's "user filled
this" answer.

| Who | Can | Stopped by |
| --- | --- | --- |
| An agent reading OB or a thread | see names, path, machine, state | values aren't there |
| An agent calling plugin RPCs (`bb plugin rpc call`, it shows up as `{kind: "client"}`) | open a session for a waiting item and save values of its choosing | names, path, machine and thread come from the item; the item must be waiting; no overwrite unless the item says so; the path stays in the thread's workspace or storage; mode 600 |
| The same agent | use the user's session | the nonce exists only in the RPC answer to the user's card and in its component |
| The same agent | replay a save | the session is deleted on first use |
| A path in the item (`writeEnv`) | point outside the thread's folders | `resolveTarget`, and bb's `rootPath` check on the real path at write |
| A symlink at the env file | redirect the write | probe refuses it before reading and before writing |
| A concurrent edit | lose another write | `expectedSha256` |

Remaining risk:

- Any client with the user's bb session, agents included, can call these RPCs. An agent can
  fill a waiting secret item with its own values, and the item reads as answered. It gets no
  file access it doesn't have already (it has a shell in that workspace), but the answer can't
  prove a person typed the values. Opening a new session also ends the user's open one.
- Between the probe and the write, a process on that machine could swap the file for a symlink
  inside the same root. The daemon follows it; the `rootPath` check still keeps the write in the
  root. bb's write API has no no-follow flag.
- The plugin server holds the file's other lines in memory during the merge, as bb's own
  secrets plugin does.
- Values cross the bb server and the host daemon connection in the `files.write` call, the same
  path bb's own secret form uses.

## Fallback

`inbox.openSecretInput` falls back to the thread route only when the input can't work: the
thread has no workspace bb knows. A refusal (path, symlink, overwrite, machine) stays a refusal:
the thread route would write past it. The card also offers "Use bb's form in the thread", which
runs `inbox.requestSecret` as before.

## Overwrite: a label, not a schema field

An item asks for overwrite with the root label `secret.overwrite` = `yes`, set by the filer
through `create_task` labels or `set_labels` later. bb.ask@1 stays exactly as registered on the
live board: OB refuses any change to a registered version (409 `schema_immutable`), so a schema
field couldn't land there.

- The projection reads it into `Item.secretOverwrite`: true only for the exact value `yes`.
  `true`, `YES`, `1`, an empty value or no label all mean no overwrite.
- The server reads it from the OB item at open and again at save. No RPC input carries it.
  If it changes while an input is open, Save refuses.
- The plugin's own `secret.*` writes (state, retry, cleanup) come from `secretFormLabels`, whose
  keys don't include `secret.overwrite`. They never set or clear it, which a test covers for a
  cancel, an expiry, a retry through the thread and a save.
- The card says before Save which names it will replace (`session.replaces`, the declared names
  the file set when the input opened).
