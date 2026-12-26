# Issue 21: provider toggle

Choices made while building the toggle in `ui/src/chat`.

- The two radio buttons are labelled "Use Claude" and "Use Codex", so their names differ from those of the chat list's provider filter.
- The toggle sits above the message field, with the chip, the prompt and any error under it. The `toggle` prop of `App` from issue 18 is gone.
- The position moves only when the host says so. A flip made while the host has not yet answered the last one is ignored.
- Flipping back to the current provider cancels at once, even during a turn, as there is nothing to choose.
- The prompt takes the keyboard focus, and Escape closes it without changing anything.
- If the first message of a new chat fails and the user then picks the other provider, a new chat is made. The empty one stays in the list.
- A new chat keeps the provider it was made with in view, and the project remembers it from the moment the chat is made.
- A staged move cannot be carried out yet, so sending with one staged shows the host's "that is not available yet".
- The new chat's toggle is disabled while its first message is sent, and enabled again if that fails.
- The prompt closes on any later word from the host that no turn is under way, even if the window never saw the turn run.
- A `choice_required` answer is dropped if a turn has ended since the move was asked for, even when another turn is already running.
