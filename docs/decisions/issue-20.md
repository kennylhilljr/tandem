# Issue 20: stage and cancel provider moves

Choices made while building `host/src/chat/staging.ts`.

- The protocol has a new failure reason, `choice_required`, so the UI can offer "after this turn" and "stop and move".
- Staging or cancelling while a chat is moving is refused with the reason `turn_running`.
- Cancelling with nothing staged writes and publishes nothing.
- Staging for a provider with no adapter is refused.
- `whenRunning` is ignored when no turn is running and no approval is pending.
- "Stop and move" holds the chat's queue until the target is saved, so a send, cancel or interrupt made meanwhile runs after it.
- A plain interrupt also holds the queue until the turn has stopped or the stop has failed.
- A send made while an interrupt is under way waits for it, then is accepted or refused by the state the chat is in.
