Build milestones M0 to M3 of Tandem: a Mac app with one chat list for Claude and Codex, a provider toggle that follows the open chat, and chats that can move between providers. Read `AGENTS.md`, `docs/prd/PRD-v1.md`, and component PRDs 01 to 04 first. This is a full specification that the owner approved on 2026-12-24: keep its decisions, never edit an approved document in place, and carry on without waiting for the owner. The owner wants no questions until the app is ready to test, so choose the smaller, easier-to-undo option and record each choice in `docs/decisions.md`.

Start with the project skeleton: a Tauri 2 shell in `src-tauri/`, a Node and TypeScript agent host in `host/`, a React UI in `ui/`, and `tools/ci.sh`, which runs every check and passes offline once dependencies are installed. Later acceptance commands depend on it.

Then build, in this order:

1. M0, adapters (PRD-02): the adapter contract and normalized events, fake adapters in `host/test/fakes`, the Claude adapter on the Claude Agent SDK, the Codex adapter on `codex app-server` over stdio, and `tools/smoke.sh` for the owner to run against the real providers.
2. M1, one provider end to end (PRD-01): the store with append-only events, the chat service, sidecar lifecycle, the Keychain bridge behind an interface with a fake, and a chat view that streams a turn.
3. M2, unified chat (PRD-03): the project list, one chat list with provider badges and a live indicator, and the composer toggle with every row of the toggle behavior table.
4. M3, provider move (PRD-04): segments, the divider event, handoff and catch-up packets with a deterministic fake summarizer, and the move rules for a running turn and pending approvals.

Also give each chat its own git worktree outside the repo (the worktree part of PRD-05), because a move needs git state. Leave the approval gate, audit view, handoff review, race mode, ctxd, skills, and the dispatch endpoint for the next goal; where M0 to M3 need an approval answer, use a simple "ask in the chat view" prompt behind an interface the gate can replace later.

Tests use the fake adapters, a fake Keychain, and temporary folders. Never start the real `claude` or `codex`, never read the Keychain, never touch the network or the user's home folder in a test. Follow the naming rules in `AGENTS.md`.

Done means: `tools/ci.sh` passes; every requirement TDM-CHAT-001, TDM-CHAT-002, TDM-TOG-001, TDM-TOG-002, TDM-TOG-003, TDM-MOVE-001, TDM-MOVE-002, TDM-MOVE-003, TDM-MOVE-004, TDM-SEC-001, and TDM-SEC-002 has a passing test that cites it; and the README says how to install dependencies, run the app in development, build the `.app`, and run `tools/smoke.sh`.

List these as owner checks, not agent work: running `tools/smoke.sh` with real sign-ins, deciding between subscription sign-in and API keys, and trying the built app by hand.
