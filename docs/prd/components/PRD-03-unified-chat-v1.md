# PRD-03 Unified chat (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-CHAT-001, TDM-CHAT-002, TDM-TOG-001, TDM-TOG-002, TDM-TOG-003. See parent sections 5.1 and 5.2.

## Scope

- Project list and one chat list per project, newest activity first, with provider badges and a live indicator.
- Chat view rendering normalized events with streaming, tool blocks, file change blocks, and approval prompts.
- Composer with the two-position provider toggle.

## Toggle behavior

| Situation | Result |
|---|---|
| New chat | The toggle position picks the provider; the last position is remembered per project |
| Open an existing chat | The toggle moves to that chat's provider; no event is written |
| Flip inside an open chat | A provider move is staged; a chip says the next message goes to the other provider |
| Flip back before sending | The staged move is cancelled; no segment is created |
| Flip while a turn runs | Offer "after this turn" or "stop and move" (PRD-04) |

## Rules

- Toggle state is derived from the open chat's current provider plus any staged move; it is never a global setting.
- Search and provider filter exist, but the default view is all chats.
