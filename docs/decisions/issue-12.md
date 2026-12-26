# Issue 12: chat service for one provider

- `createChat` and `send` resolve once the provider has accepted or refused the turn. The turn runs on and reports through `subscribe`. `settled` resolves when it ends.
- A blank message is refused. A refusal is a `ChatError` with a `code`.
- The title is cut from the stored, redacted message, so that cutting cannot leave part of a key.
- An approval is answered through the decider. The service records the answer before it returns it to the adapter. If it cannot record it, the action is cancelled. If the decider fails, the action is denied.
- A request still open when its turn ends is recorded as cancelled.
- `recover` adds only `turn_interrupted`. A request left open by a restart gets no `approval_resolved`, so a reader of the events treats it as closed by the interruption.
- When a turn's stream fails, the service stops the provider before the chat returns to idle. If the provider refuses, the chat stays running and takes no new message until `interrupt` succeeds or the app restarts, because the provider may still be changing the worktree.
- Only one interrupt call to the provider waits at a time, and a turn is not released while one does, even after the stream has ended. A late interrupt could otherwise stop the next turn on the same ref.
- Once a turn starts closing, the service sends the provider no new interrupt. A late caller waits for the turn to finish instead.
