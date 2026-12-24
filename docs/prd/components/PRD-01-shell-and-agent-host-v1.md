# PRD-01 Shell and agent host (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-SEC-001, TDM-SEC-002.

## Scope

- Tauri 2 shell: one window, starts and stops the Node sidecar, restarts it if it dies, and shuts it down on quit.
- Agent host: a Node process under `host/` that exposes a local request and event channel to the UI (stdio or a Unix socket; never a TCP port open to the network).
- Store: one SQLite file in Application Support holding the entities in parent section 7. Events are append-only.
- Keychain bridge: the shell reads and writes provider keys in Keychain on the host's request. The host holds a key in memory only.

## Rules

- A crash of the sidecar never loses a committed event; on restart, running chats are marked interrupted and can be resumed.
- Nothing but the two adapters opens an outbound connection (TDM-SEC-002). A test scans the host source for network imports outside `host/src/adapters`.
- A test writes a marker key through a fake Keychain and proves it appears in no file under the data folder (TDM-SEC-001).

## Out of scope

Auto-update, code signing, and notarization.
