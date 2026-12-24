# Rules for agents working on this repository

The approved design is `docs/prd/PRD-v1.md` plus the component PRDs in `docs/prd/components`. Read the parts that cover what you are changing. Never edit an approved document in place: a change to a PRD is a new numbered file (`PRD-v2.md`) and counts as a change to the goal.

## Stack

- Shell: Tauri 2 (Rust), kept thin: window, sidecar lifecycle, Keychain bridge.
- Agent host: Node sidecar in TypeScript under `host/`. It owns the SQLite store, the chat service, both provider adapters, worktrees, and the approval gate.
- UI: TypeScript and React under `ui/`, talking only to the agent host.
- Tests: Vitest for `host/` and `ui/`, `cargo test` for the shell.

Prefer the standard library and small, well-known packages. Every new dependency needs a one-line reason in the pull request.

## Ground rules

- Tests never touch the network, the real Claude or Codex, GitHub, the Keychain, or anything under the user's home folder. Use the fake provider adapters in `host/test/fakes` and temporary folders.
- Real providers are reached only from `host/src/adapters/claude` and `host/src/adapters/codex`. Nothing else imports a vendor SDK or spawns a vendor binary.
- The chat service never branches on provider name. Provider differences live behind the adapter contract in PRD-02.
- Events are append-only. Never update or delete an event row.
- No secret is ever written to SQLite, logs, events, fixtures, or the repository.
- No telemetry and no outbound connection other than the two provider adapters.
- Do not modify, script, or read data from the vendor desktop apps.
- Cite the requirement ID (for example `TDM-MOVE-001`) in the name or comment of each test that proves it.

## Naming

Keep file and folder names clear of the words `auth`, `oauth`, `login`, `session`, `secret`, `credential`, `install`, and `deploy`. Use `signin`, `segment`, `keychain`, and `setup` instead. Those words mark a change as high risk for the build controller.

## Layout

| Path | What it holds |
|---|---|
| `src-tauri/` | Rust shell |
| `host/src/store` | SQLite schema and access |
| `host/src/chat` | Chat service, segments, provider moves, handoff packets |
| `host/src/adapters` | Adapter contract, Claude adapter, Codex adapter |
| `host/src/worktrees` | Git worktree manager |
| `host/src/approvals` | Approval gate and audit log |
| `host/test/fakes` | Fake provider adapters for tests |
| `ui/` | App window |
| `tools/ci.sh` | Runs every check; must pass offline once dependencies are installed |
| `tools/smoke.sh` | Owner-run check against the real providers; never run in tests |

## Writing

Plain words and sentence case in prose, comments, and UI text. No emojis. No em-dashes or en-dashes.
