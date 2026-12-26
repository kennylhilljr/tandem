# Issue 19: project list and chat list

Choices made while building `ui/src/list`.

- The window opens on the chat with the newest activity and on its project, or on the first project if there are no chats. Choosing another project opens no chat.
- The chat list is part of `App`, so the `sidebar` prop from issue 18 is gone.
- The search, like the provider filter, starts empty when the app opens or the project changes. The offer to clear a list with everything hidden clears both.
- A chat that is being moved shows the live indicator, with the text "moving".
- A new chat is made when its first message is sent, then the message is sent to it. If sending fails, the empty chat stays in the list, and sending again from the same composer uses it.
- The path in the Add project form has spaces at its ends removed. `~` is not expanded.
