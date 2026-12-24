# PRD-02 Provider adapters (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-CTX-001. See parent sections 3 and 6.

## Scope

- The adapter contract in parent section 6.1 as a TypeScript interface, and the normalized event types in 6.2.
- Claude adapter on the Claude Agent SDK `query()` function with `resume` and `forkSession`.
- Codex adapter on one long-lived `codex app-server` child over stdio, using `thread/start`, `thread/resume`, `thread/fork`, `turn/start`, `turn/interrupt`, and the two `requestApproval` server requests.
- Fake adapters in `host/test/fakes` that script event streams, approvals, errors, and slow turns. Every test outside the adapter folders uses the fakes.
- `tools/smoke.sh`: an owner-run script that sends one prompt to each real provider, resumes each, and prints which sign-in worked. It is never run by tests or CI.

## Rules

- Pin the SDK version and the Codex version the protocol types were generated from; record both in `host/src/adapters/VERSIONS.md`.
- Adapter unit tests replay recorded, hand-written protocol transcripts; they do not start a vendor binary.
- Both adapters are started with the same MCP server list and skill folder (TDM-CTX-001).
- The raw provider payload is stored with each normalized event.
