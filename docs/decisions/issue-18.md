# Issue 18: chat view

Choices made while building `ui/src/chat`.

- The open chat is the one with the newest activity in any project. It does not change by itself after that.
- The host counts as starting until it has answered with its projects and chats.
- The chat list goes in the `sidebar` prop of `App` and the provider toggle in the `toggle` prop. Both are empty for now.
- A chat with no turn under way shows an unfinished tool as stopped and an open approval request as cancelled.
- Allow and Deny stay disabled until the host lists the request, because an answer needs the host's own id. If an answer fails, they can be clicked again.
- The message field can be edited while a turn runs, so the next message can be drafted. Enter does nothing until the turn is over.
- Tool blocks and diffs start collapsed.
