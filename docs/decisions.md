# Decisions

This file records where the approved design in `docs/prd` and `docs/goals` contradicts itself or leaves a gap, and how the build settles each case. The approved documents are never edited. Each entry can be changed later.

## Where later decisions go

Each issue records its own decisions in `docs/decisions/<issue-key>.md`, where `<issue-key>` names the issue, for example `docs/decisions/issue-30.md`. One file per issue means two branches never edit the same file. Read this file and that folder, if it exists, before making a choice. A later entry that replaces an earlier one says which entry it replaces. The file name must pass `tools/check-names.sh`. The notes of goal 1 are folded into this file, and later notes are folded in the same way once their branches are merged.

## Contradictions and resolutions

| # | Contradiction | Resolution |
|---|---|---|
| 1 | The parent PRD build order starts with the adapters (M0). Goal 1 starts with the project skeleton. | Build the skeleton first, then M0 onward. The adapters need a project to live in. |
| 2 | Parent section 8 removes a deleted chat's events. `AGENTS.md` and section 7 say events are never deleted. | Deleting a chat marks it deleted and hides it. Its event rows stay. The worktree is removed after confirmation and the branch is archived first. Deleting a chat is not built yet. |
| 3 | PRD-04 lists writing the divider before starting the incoming provider, and also says no divider is written if that provider fails to start. | Start or resume the incoming provider first. Close the old segment and append the divider only after that succeeds. |
| 4 | TDM-SEC-002 allows outbound connections only from the two adapters, while section 8 lets agent commands use the network after approval and lists `git push` and pull requests. | TDM-SEC-002 covers Tandem's own modules. Commands run by an agent or by git after a recorded approval are user actions and are logged. |
| 5 | Goals ask for every choice in `docs/decisions.md`, while parallel issues editing one file would conflict. | Use the per-issue files described above. This file holds the design-level entries. |
| 6 | A race "Keep" merges into the chat's branch in TDM-RACE-002 and PRD-07, but section 8 names the chat's base branch. | Keep merges into the chat's branch and still needs a recorded approval. Merging into the base branch needs its own approval. |

## Assumptions

- The UI cannot open a socket or pipe itself, so the shell relays requests and events between the webview and the agent host over the host's stdio.
- The agent host runs on the Node already on the Mac, version 22.13 or later. That version has `node:sqlite` without a flag, so no SQLite package is declared. The app does not bundle Node.
- The Keychain bridge in the shell is for Tandem's own provider keys. The "Denied" rule in section 8 is about agent actions, which never reach that bridge.
- Provider config folders are off limits to agent actions. The vendor SDK and binary still read and write their own files when an adapter runs them. Tandem itself does not read them.
- A reviewer segment has its own provider session and does not change the chat's current provider.
- Provider-specific choices, such as how Codex is seeded with a packet or which model summarizes, live inside the adapters so the chat service never branches on provider name.

## Project setup

- `tools/check-names.sh` matches banned words anywhere in a path, ignoring case. This also rejects words such as "author". It checks tracked files and new files that are not ignored.
- `tools/setup.sh` and `tools/ci.sh` look in `~/.cargo/bin` when `cargo` is not on `PATH`.
- When an x86_64 Rust toolchain runs on Apple silicon and the Command Line Tools are arm64 only, the C compiler and archiver must be started natively. `tools/ci.sh` does this itself. `.cargo/config.toml` does the same through `tools/native` for any cargo run from the repository, for the x86_64 macOS target only. The `tools/ci.sh` copy takes precedence there. With that toolchain the app is built for x86_64, and installing the arm64 toolchain makes it arm64.
- `host/tsconfig.json` type checks sources and tests. `host/tsconfig.build.json` compiles only `host/src`, so the output is `host/dist/main.js`.
- TypeScript stays on 5.9 and jsdom on 27, which support Node 22.13.
- The content security policy allows only the app itself and Tauri's `ipc:` scheme. It targets macOS only, as the design does.

## Outbound connection scan (issue 2)

Choices made while building the TDM-SEC-002 source scan in `host/test/security`.

- JavaScript and TypeScript are parsed with the TypeScript compiler, already a development dependency, so comments and strings are not mistaken for code. Rust has its comments and strings removed before matching.
- Outside the adapters, the host may not import a module whose name is computed, because the scan cannot check it.
- Type annotations such as `typeof fetch` are allowed. A type import from a banned module is not.
- Outside the adapters, host code may import only relative files, Node builtins, and packages listed in `HOST_PACKAGES`, which is empty today. This covers every vendor SDK.
- The shell may depend only on the crates listed in `SHELL_CRATES`. A new crate is added there once it is known to open no connection.
- A local function or variable named like a banned global is allowed.
- The UI may not import the listed network modules or the Tauri HTTP, WebSocket, or upload plugins, in addition to the banned globals.
- The content security policy must set `default-src` and `form-action`, and may name only quoted keywords and the `ipc:`, `data:`, `blob:`, and `asset:` schemes.
- Files named `*.test.*` or `*.spec.*`, and folders named `__tests__` or `__mocks__`, count as tests and are not scanned.
- The scan catches ordinary code, not code written to hide a connection, and does not look inside dependencies.

## Adapter contract, normalized events and fake adapters (issue 3)

- An approval decision of "deny" refuses the action and the turn goes on. "cancel" also stops the turn, which ends as interrupted.
- A failed turn ends with `error` only. `turn_done` reports "completed" or "interrupted".
- An approval request is a command, a file change, or another tool.
- `send` returns the ref to use from then on. `resume` returns nothing and `fork` returns the new ref.
- An MCP server entry is a command or a URL, with no environment values or headers, so no key can be placed in it. Add fields when a server needs them.

## Claude adapter (issue 4)

- Claude branches a conversation only as part of a turn. `fork` returns a placeholder ref, and the first `send` on it forks with `forkSession` and returns the real ref. When the adapter has seen the parent complete a turn, the placeholder also records that point, so later turns in the parent stay out of the fork. After an app restart the adapter has not seen it, and the fork takes the parent as it is at the first send.
- No settings files are loaded. That also leaves out the repository's `CLAUDE.md`, which the SDK reads only with project settings. Managed settings set by a Mac administrator still apply.
- Only the shared MCP servers are used (`strictMcpConfig`).
- The shared skill folder is not passed to Claude yet. Repo skills belong to PRD-08.
- Turns use Claude Code's own system prompt.
- Accept-edits mode also lets Claude run simple file commands inside the working folder, such as `mkdir`, `mv` and `rm`, without asking.
- A supplied key is in the environment of the Claude process, so commands Claude runs can read it. The adapter removes the key from events, approval requests, summaries and errors.
- Keys the host inherited in its own environment are removed in the same way, by a fixed list of variable names (`INHERITED_KEYS`). Values of any length are removed, so a very short one also garbles ordinary text. For inherited headers, the whole line, the value, the token after a scheme such as `Bearer`, a decoded `Basic` password, and the value of each cookie in a `Cookie` header are removed. A few standard headers that never hold a key, such as `anthropic-beta`, are left alone.
- Redaction skips the fields that give an event its shape, such as types, statuses and ids. It covers everything inside tool input and tool output.
- A sign-in that Claude keeps in its own files or in Keychain is not known to the adapter, so it cannot be removed.
- Streamed text that could be the start of a key waits until it is clear. If the message or turn ends first, the text is shown, unless it is more than half of a key. The same rule applies to the end of every other text, so a finished message matches its deltas.
- Deleted files are not reported as `file_changed`, because only the file editing tools report a structured change.

## Codex adapter

Choices made while building the Codex adapter in `host/src/adapters/codex`.

### Giving Codex a provider key

The documentation could not be read: network access to learn.chatgpt.com was denied on 2026-12-25. No supported way is therefore confirmed from the documentation, and the adapter uses the child's environment. **The smoke check must confirm that this works.**

- When the key supplier returns a key, the child gets it as `CODEX_API_KEY` and `OPENAI_API_KEY`. The installed Codex 0.178.0 program contains the message "Run `codex login` or set CODEX_API_KEY", which is a hint, not proof that `app-server` reads it.
- The adapter never calls `account/login/start` or `codex login`, which store the key.
- Codex's `shell_snapshot` feature is on by default and saves the shell environment to a file, so a child that holds a key is started with `--disable shell_snapshot`.
- Commands the agent runs do not get the key: `shell_environment_policy.exclude` names both variables. This replaces the user's own exclude list for Tandem threads.
- The key is replaced with "[key removed]" in events, approval requests and error messages. A key split across two message deltas would not be caught.
- A running child keeps the key it started with. A changed or removed key applies to the next child. Until then the exclude list above stays in place, even when the supplier no longer returns a key.
- If a saved Codex sign-in takes priority over the variables, the smoke check will show it. The next thing to try is `account/login/start` with `cli_auth_credentials_store` set to `ephemeral`, which the generated schema lists as a store that is not a file.

### Protocol

The generated schema of the installed Codex 0.178.0 (`codex app-server generate-ts`) was used to check the method names, item shapes, approval decisions and `skills/extraRoots/set`. It is a schema, not a run against the server, and no version is pinned yet, so the list in `VERSIONS.md` still stands. The smoke check must also confirm:

- The `config` keys `approvals_reviewer`, `sandbox_workspace_write.network_access`, `sandbox_workspace_write.writable_roots`, `mcp_servers.<name>`, `model_reasoning_effort` and `shell_environment_policy.exclude` take effect.
- `skills/extraRoots/set` makes the shared skills available and writes nothing to the user's configuration.

### Choices

- Every thread uses the `workspace-write` sandbox with network off and no extra writable folders, and the `on-request` approval policy, with the user as reviewer. These override the user's Codex configuration.
- The shared skill folder is set with `skills/extraRoots/set`, once per child. MCP servers are passed in the thread's `config`, so a server name may hold only letters, digits, `-` and `_`. The user's own MCP servers stay available.
- A seed is wrapped in `<context_from_earlier>` tags. It goes before the message of whichever turn carries it, including a catch-up packet on a later `send`. The `injectSeed` option uses `thread/inject_items` instead.
- `resume` only checks that the adapter is open. The next `send` calls `thread/resume`, because only it has the folder and shared context to load the thread with.
- A fork of a thread this child has loaded keeps its settings. Otherwise the next `send` resumes the fork with them.
- An approval that arrives for no running turn is declined.
- An interrupted or cancelled turn ends when Codex reports it, or after 5 seconds. If Codex refuses the interrupt, the turn goes on and `interrupt` rejects.
- `summarize` uses Codex's default model unless `summaryModel` is set. It has a read-only sandbox, but Codex offers no switch that removes every tool, so it can still read files. Its thread stays in Codex's history.
- `skills/extraRoots/set` was added to the types in `protocol.ts`.

## Smoke script (issue 7)

Choices made while building `tools/smoke.sh` and `host/src/adapters/smoke.ts` (issue 7).

- Without `--api-key`, the runner removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` and `CODEX_API_KEY` from its environment, so that "existing sign-in" means the existing sign-in.
- With `--api-key`, Codex gets an empty temporary `CODEX_HOME`, so a saved sign-in cannot answer in place of the key. The user's Codex configuration is not read in that run. This does not show whether a saved sign-in takes priority over a key, which is still open (see the Codex adapter section).
- The resume check closes the adapter and opens a new one, as after an app restart.
- A seeding method whose fact is not recalled counts as a failed check.
- A turn or resume with no result after three minutes fails, and so does a close after ten seconds, so the checks after it still run. Every approval request is denied.
- The shell script makes the temporary git repository, because host code outside the adapters may not start processes.
- An unknown option is reported without repeating it, because it could be a key pasted by mistake.

## SQLite store (issue 8)

- `redact` is applied to every free text a caller supplies: project name, repo path, chat title, worktree path, branch, base commit, provider reference, event body, raw payload and packet. An id chosen by the caller is refused if `redact` would change it, because the caller goes on using that id. Fixed values such as the provider and status are limited by the schema.
- Bodies, raw payloads and packets are redacted one string at a time, keys included, before they are serialized. A key that JSON escapes is still found, and the stored text always parses. When redacted keys collide, the later ones get a number, such as `[redacted] (2)`, so no entry is lost. A rule that needs both a field name and its value in one text will not match.
- Besides update and delete triggers, an insert trigger rejects a row that reuses an event id or a chat's sequence number, because `INSERT OR REPLACE` does not fire the delete trigger.
- `transaction` takes synchronous work only and may be nested. Each nested level is a savepoint. An async function is refused before it runs. If other work returns a promise, the transaction rolls back and later writes from that work fail. The store handles that promise, so it cannot end the process, and `AsyncWorkError.failure` gives its redacted error text.
- The first event appended to a segment sets its start event. The caller sets the end event.
- Times are milliseconds since the Unix epoch. A chat's last activity changes when it is created and when an event is appended.
- Bodies of Tandem's own events: `user_message` has `text`, `provider_moved` has `from`, `to`, `packetId` and `movedBy`, `approval_resolved` has `requestId` and `decision`, `turn_interrupted` has an optional `reason`.

## Keychain interface, fake and redaction (issue 11)

- A Keychain implementation reports a failure as "denied", "locked" or "unavailable", with no free text. The provider key store drops the text of any other error, because it could contain a key nobody has seen yet.
- A missing key is `undefined`. An unreadable Keychain is always an error.
- After a failed save or removal the key in memory is dropped, and the next use reads the Keychain again.
- Keys are trimmed. A new key that is blank or has a space or line break inside is refused.
- The redactor cannot forget a key. It learns a key before it is saved and as soon as it is read.
- The redactor hides a key as it is and as escaped by JSON or by Node's `inspect`, at any depth of nesting. Keys that overlap in the text are hidden as one. It does not look for other encodings such as base64.
- `createProviderKeys` returns two parts. `keys` can only check, set and remove, and is safe to pass around. `supplierFor` is the only way to get a key out, and stays with the code that creates the adapters.

## Chat service (issue 12)

- `createChat` and `send` resolve once the provider has accepted or refused the turn. The turn runs on and reports through `subscribe`. `settled` resolves when it ends.
- A blank message is refused. A refusal is a `ChatError` with a `code`.
- The title is cut from the stored, redacted message, so that cutting cannot leave part of a key.
- An approval is answered through the decider. The service records the answer before it returns it to the adapter. If it cannot record it, the action is cancelled. If the decider fails, the action is denied.
- A request still open when its turn ends is recorded as cancelled.
- `recover` adds only `turn_interrupted`. A request left open by a restart gets no `approval_resolved`, so a reader of the events treats it as closed by the interruption.
- When a turn's stream fails, the service stops the provider before the chat returns to idle. If the provider refuses, the chat stays running and takes no new message until `interrupt` succeeds or the app restarts, because the provider may still be changing the worktree.
- Only one interrupt call to the provider waits at a time, and a turn is not released while one does, even after the stream has ended. A late interrupt could otherwise stop the next turn on the same ref.
- Once a turn starts closing, the service sends the provider no new interrupt. A late caller waits for the turn to finish instead.

## Local protocol (issue 13)

Choices made while building `host/src/protocol` (issue 13).

- The host package is now named `@tandem/host`, because `@tandem/host/protocol` cannot resolve to a package named `host`. `package-lock.json` changes with it. `--workspace host` still works, because it matches the folder. The issue allowed only the `exports` entry as a manifest change. This rename was approved as an exception.
- The `./protocol` export has only a `types` condition, so a value import of it fails.
- Every message is an object with a `kind`. A push also has a `type`: `event_added` with `event`, or `chat_changed` with `chat`.
- Method names are the keys of `HostApi`. Params the method does not list are refused.
- Events sent to the UI leave out the raw provider payload.
- `packets.get` takes the chat and the segment the packet seeded, and returns null if there is none.
- An implementation throws `HostError` with one of a fixed list of reasons (`FailureReason`). The response has the code `failed`, the reason and the protocol's own message. No error's text reaches the UI. A new reason is added to the list when one is needed.
- The server removes `raw` from events in `chats.get` results and `event_added` pushes.
- Once the output cannot be written, the server stops reading and runs no further request.
- The 8 MB limit counts the bytes of a line without its newline. A last line with no newline is dropped.
- The server never answers a `keychain_response`. A Keychain request waits until the shell replies or the input closes.
- `serveStdio` keeps stdout for protocol lines and sends any other write to it, such as `console.log`, to stderr. The entry point does not call it: it gets the same effect from `claimStdout`.

## Agent host (issue 14)

- `chats.create` makes the chat and its worktree and starts no turn, because the protocol sends the first message with `chats.send`. A chat with no title takes one from its first message.
- `projects.add` returns the existing project when the repository was already added. The name defaults to the folder name and the provider to Claude.
- `not_available` is a new failure reason in the protocol. The move methods and `packets.get` are now built, so no method answers with it.
- When a provider refuses a turn, `chats.send` still succeeds. The refusal is an `error` event in the chat.
- Before it stores any text of the user, the host reads the stored keys, so that the redactor knows them. While a key cannot be read, adding a project, creating a chat and sending a message are refused with `keychain_failed`, and each new request tries again. This also applies to a user who has no key and signs in through the provider, because the host cannot tell that there is no key.
- `chats.get` reads the stored keys too. While one cannot be read, the chat is shown with the text of its errors replaced, because an error may be older than the key.
- The Keychain bridge waits 60 seconds for the shell, so that the user can answer a macOS prompt. Every failure is reported as "unavailable", because the protocol server does not pass on the shell's error code. A request that timed out is removed from the protocol server, and a late reply is ignored.
- Error events and open approval requests are redacted again on their way to the UI. Error events may be older than the key, and approval requests do not come from the store. The provider's request id is redacted as well, because an answer uses Tandem's own approval id.
- `shared` is a parameter of a turn, not of an adapter. The registry returns it next to the adapters, and the chat service passes that one value to both.
- On shutdown the providers get 2 seconds to stop their turns. Then the adapters are closed anyway, which leaves time for the store within the 5 second limit. The exit code is 0 after a clean stop and 1 after a forced one or a crash.
- The data folder is set to mode 0700 at every start, also when it is an existing folder named by `TANDEM_DATA_DIR`. It holds `tandem.db` and `worktrees`.

## Agent host sidecar and the built app (issue 15)

- The log is `host.log` in the folder the host uses for its store (`TANDEM_DATA_DIR`, or `~/Library/Application Support/Tandem`). At 1 MB it moves to `host.log.1`, so the two files stay within 2 MB.
- A `TANDEM_NODE` that is not an executable file is passed over, and the search goes on.
- The host is `ready` when it answers a `projects.list` request that the shell sends with the id `tandem-shell-ready`. The webview cannot use that id.
- Restart delays start at half a second and double with each failure in the last minute. Any exit that the shell did not ask for counts, also with exit code 0. After the fifth the host stays stopped until the app is reopened.
- The host runs in its own process group. The group is killed when the host exits, so that provider processes are not left behind. A process that starts a group of its own is out of reach.
- A built app carries `host/dist`, `host/package.json` and the host's production packages, the Claude Agent SDK among them. It also carries the SDK's native Claude Code program for the processor the build ran on, and `tools/check-staged-host.mjs` fails the build if the two do not resolve from the staged folder. Node and Codex are not included, and the app is not signed.
- A development build leaves the resources out, so that `cargo test` works before the host is built.
- When the shell gives up on the host, the window shows its message in place of the general "The agent host has stopped."
- In the messages between the shell and the window, `host_send` takes one argument, `line`, a request as JSON text. `host-message` carries one line of JSON text. `host-status` carries `{ "state": "starting" }`, `{ "state": "ready" }` or `{ "state": "failed", "message": ... }`. Only `ui/src/host/tauri-transport.ts` and `ui/src/host/shell-status.ts` know this.
- The UI client still knows only `ready` and `stopped`. A failed host is `stopped`, and so is one that starts again after it ran, because its open requests are lost. The first start is not.
- `.cargo/config.toml` starts the C compiler and archiver through `tools/native` for the x86_64 macOS target, so a plain `cargo test` from the repository also links with an x86_64 Rust toolchain on Apple silicon. `tools/ci.sh` keeps its own copy, which takes precedence there. Other targets are not affected.
- Up to 16 MB of requests may wait for a host that is slow to read. After that `host_send` fails at once with "the agent host is busy". Keychain replies have 1 MB more, so requests cannot crowd them out. A reply that does not fit is dropped, and the host's own time limit ends its wait.
- `starting` is reported once before the first start and again only after `ready`. Restarts before the host is ready do not repeat it, because the status has not changed.
- The window asks `host_status` once its listeners are in place, and holds its requests until the answer. If the host was already ready, the next `starting` is a restart and ends the open requests. A status event that arrives before the answer wins over it.

## Keychain bridge in the shell (issue 16)

- Keys are generic passwords in the user's Keychain under the service name `Tandem`, with the account `claude` or `codex`. The account is a Rust enum, so a store cannot be asked for any other item.
- Failures have the codes `denied`, `locked` and `unavailable`, the same words the host uses. Another account, an unknown action, or a missing or empty key is `invalid_request`. The messages are fixed text and never quote the request.
- Keychain calls run one at a time, in the order asked, on one thread of their own. A set is therefore never overtaken by a later get, and macOS shows one prompt at a time. While a prompt is open, later Keychain requests wait, and the host's 60 second limit still applies to each.
- A call the host has given up on is still carried out once the user answers the prompt. Its reply is ignored by the host.
- A reply goes only to the host process that asked. Each host counts its request ids from 1, so a restarted host could otherwise take a late reply for its own.
- A stored key that is not valid UTF-8 is reported as `unavailable`.
- `host/vitest.config.ts` gives a poll 15 seconds and a test 30 seconds. Many host tests run real git, and the default poll limit of 1 second failed a check on a busy machine. No assertion changed.

## UI host client and transcript builder (issue 17)

Choices made while building `ui/src/host` and `ui/src/transcript`.

- The host is taken to be running until `stopped` arrives. Each `ready` tells views to reload, also one with no `stopped` before it.
- A call made while the host is stopped is rejected at once. A call that was waiting is rejected with a note that the action may or may not have happened. Nothing is sent again by itself.
- Events do not name their provider, so `buildTranscript` takes the chat's segments as an optional second argument. Without them the dividers are used. A followed chat is loaded again when an event belongs to a segment it has not loaded.
- Only the events before a missing number are shown. The chat is loaded again while each load gets further, then an error is reported.
- A completed turn adds no line. A request or tool left open when its turn is over shows as cancelled or stopped. An error event does not say whether the turn ended, so it closes nothing: after a failed turn, a tool shows as running until the next message. The chat view should not show it as live once the chat is idle.
- A request still waiting to be sent when the host stops or the client closes is never sent.

## Chat view (issue 18)

Choices made while building `ui/src/chat`.

- The open chat is the one with the newest activity in any project. It does not change by itself after that.
- The host counts as starting until it has answered with its projects and chats.
- The provider toggle is passed to the chat view, and to the composer of a new chat.
- A chat with no turn under way shows an unfinished tool as stopped and an open approval request as cancelled.
- Allow and Deny stay disabled until the host lists the request, because an answer needs the host's own id. If an answer fails, they can be clicked again.
- The message field can be edited while a turn runs, so the next message can be drafted. Enter does nothing until the turn is over.
- Tool blocks and diffs start collapsed.

## Project list and chat list (issue 19)

Choices made while building `ui/src/list`.

- The window opens on the chat with the newest activity and on its project, or on the first project if there are no chats. Choosing another project opens no chat.
- The project list and the chat list are part of `App`.
- The search, like the provider filter, starts empty when the app opens or the project changes. The offer to clear a list with everything hidden clears both.
- A chat that is being moved shows the live indicator, with the text "moving".
- A new chat is made when its first message is sent, then the message is sent to it. If sending fails, the empty chat stays in the list, and sending again from the same composer uses it.
- The path in the Add project form has spaces at its ends removed. `~` is not expanded.

## Stage and cancel provider moves (issue 20)

Choices made while building `host/src/chat/staging.ts`.

- The protocol has a new failure reason, `choice_required`, so the UI can offer "after this turn" and "stop and move".
- Staging or cancelling while a chat is moving is refused with the reason `turn_running`.
- Cancelling with nothing staged writes and publishes nothing.
- Staging for a provider with no adapter is refused.
- `whenRunning` is ignored when no turn is running and no approval is pending.
- "Stop and move" holds the chat's queue until the target is saved, so a send, cancel or interrupt made meanwhile runs after it.
- A plain interrupt also holds the queue until the turn has stopped or the stop has failed.
- A send made while an interrupt is under way waits for it, then is accepted or refused by the state the chat is in.

## Handoff and catch-up packets (issue 22)

Choices made while building `host/src/chat/packet.ts`.

- A turn runs from one user message to the next. Events before the first user message in a range count as a turn if they hold a message, a tool name or a changed file.
- A turn over 8,000 characters keeps its start and its end, with a note between them that says how much was left out. The limit includes the note.
- One summarizer call gets at most 100,000 characters of history. Longer text goes in parts, one at a time, and summaries that are together still too long are summarized again.
- The 60 second limit applies to each call. A call that runs over is not cancelled, because the adapter contract has no way to, and its answer is ignored.
- If any call fails, the whole summary is the plain extract: the older text itself, at most 24,000 characters, keeping its start and its end with a note. The packet records why.
- The git state in a packet has no separate list of untracked files, because the status already lists them.

## Carrying out a staged move (issue 23)

Choices made while building `host/src/chat/move.ts`.

- The `provider_moved` event belongs to the new segment, so the old segment ends at the last thing its provider did. Its body has `from`, `to`, `packetId` and `movedBy`.
- A catch-up goes to the target's latest segment that has a reference. A target with none gets a full handoff.
- A chat that no provider has worked in yet moves with no divider and no packet. If that provider refuses, no error event is written, because there is no segment to hold it.
- While a chat is moving, a send, a stage and a cancel are refused as `turn_running`. An interrupt, or the host shutting down, gives the move up if the provider has not been called, and otherwise stops the new turn once it is accepted.
- A move that does not happen fails `chats.send` with the reason `provider_failed`, so the composer keeps the message. This differs from a send with no move, which succeeds and shows the refusal as an event.
- The chat returns to `idle` after a move that did not happen.
- If the outgoing provider has no adapter, the packet holds a plain extract in place of a summary.
- `packets.get` reads the stored keys and redacts the packet again before showing it.

## Panel for optional provider keys (issue 25)

Choices made while building `ui/src/providers/ProvidersPanel.tsx` and the key handling in `host/src/host.ts`.

- An adapter cannot be used again after `close()`. A key change therefore gives the provider a new adapter, and with it a new child process on the next turn. This is done the same way for every provider.
- The restart waits until the turns using the old adapter are over and its `close()` is done. Until then no new turn starts on that provider, so its old and new process never run side by side. Other providers stay available.
- A message sent meanwhile in another chat waits in `chats.send`. Nothing of it is stored and its chat stays idle until it is sent. If the running turn waits for an approval, the message waits for that answer too.
- A chat with a staged move needs both of its providers, because the outgoing one may write the summary.
- If the old adapter does not close, or no new one can be made, the provider stays unavailable. Messages to it are refused with `provider_failed` and nothing of them is stored. Each new message and each key change tries the restart again. A chat can still move away from that provider, with a plain extract in place of the summary.
- A waiting message keeps the provider it was sent to. If its chat's move is staged or cancelled meanwhile so that the provider differs, the message is refused at once with `provider_failed` and the composer keeps its text. This also gives the user a way to stop waiting.
- The adapter is also replaced after a save or removal that failed, because the Keychain may have changed before the failure was reported.
- The key field is not controlled by React, which would copy a typed key into the markup.
- After a reported failure the panel says that the change could not be confirmed, not that it did not happen. The status is read again and shows what is stored.
- The panel shows fixed sentences for errors and never the text of one. The host reports every Keychain failure with the same reason, so the panel names the likely causes together.
- `keys.status` answers for both providers at once. If either key cannot be read, the panel says that neither status is known.

## When a move counts as started (issue 55)

A provider can accept a turn and fail at once, for example when it is signed out. This replaces the point at which a move is written in contradiction 3 and in "Carrying out a staged move (issue 23)".

- A move is written at the incoming provider's first sign of work: a message, a tool, a file change, an approval request, or a turn that completes. The chat stays `moving` until then, and `chats.send` does not resolve.
- A turn that fails or is stopped before that does not move the chat. No segment, packet, divider or user message is written, the move stays staged, and `chats.send` fails with `provider_failed`.
- So Stop during this wait gives the move up. This replaces stopping the new turn once it is accepted. If the provider refuses to stop, the error is shown and the wait goes on.
- An error after any work leaves the move in place.
- The incoming provider's conversation may keep a message that Tandem did not record. A new conversation is dropped, and an earlier one is caught up again from the same point on the next move.
