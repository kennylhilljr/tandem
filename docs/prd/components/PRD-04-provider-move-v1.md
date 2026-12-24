# PRD-04 Provider move (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-MOVE-001 to TDM-MOVE-004. See parent section 5.3.

## Scope

- Segments: a chat has an ordered list of segments, each bound to one provider session reference.
- Move: on the first send after a staged move, close the current segment, write a divider event, build a handoff packet, start or resume the other provider's segment, then deliver the message.
- Handoff packet: summary of the chat so far, the most recent turns verbatim, git state of the worktree (branch, head, status, diff stat), and ctxd references. Stored and viewable from the divider.
- Catch-up packet: when moving back to a provider that already has a segment in this chat, resume that session reference and send only what happened since it last ran.

## Rules

- Events before the divider are never rewritten (TDM-MOVE-001).
- A move never starts while a turn is running or an approval is pending (TDM-MOVE-004). "Stop and move" interrupts the turn, cancels pending approvals, then moves.
- If the incoming provider fails to start, the chat stays on the current provider, the divider is not written, and the error is shown.
- The summarizer is an interface with a deterministic fake for tests; the real one uses the cheapest adequate model of the outgoing provider.
- For Codex, seed with a first-turn prompt by default; `thread/inject_items` is an option behind a setting until the smoke check shows which is more reliable.
