# Issue 23: carry out a staged move

Choices made while building `host/src/chat/move.ts`.

- The `provider_moved` event belongs to the new segment, so the old segment ends at the last thing its provider did. Its body has `from`, `to`, `packetId` and `movedBy`. This replaces the statement in `issue-8.md` that it has `from` and `to` only.
- A catch-up goes to the target's latest segment that has a reference. A target with none gets a full handoff.
- A chat that no provider has worked in yet moves with no divider and no packet. If that provider refuses, no error event is written, because there is no segment to hold it.
- While a chat is moving, a send, a stage and a cancel are refused as `turn_running`. An interrupt, or the host shutting down, gives the move up if the provider has not been called, and otherwise stops the new turn once it is accepted.
- A move that does not happen fails `chats.send` with the reason `provider_failed`, so the composer keeps the message. This differs from a send with no move, which succeeds and shows the refusal as an event.
- The chat returns to `idle` after a move that did not happen.
- If the outgoing provider has no adapter, the packet holds a plain extract in place of a summary.
- `packets.get` reads the stored keys and redacts the packet again before showing it.
