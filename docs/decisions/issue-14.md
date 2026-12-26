# Issue 14: agent host

- `chats.create` makes the chat and its worktree and starts no turn, because the protocol sends the first message with `chats.send`. A chat with no title takes one from its first message.
- `projects.add` returns the existing project when the repository was already added. The name defaults to the folder name and the provider to Claude.
- `not_available` is a new failure reason in the protocol. The move methods and `packets.get` answer with it until they are built.
- When a provider refuses a turn, `chats.send` still succeeds. The refusal is an `error` event in the chat.
- Before the first write of a run, the host reads the stored keys, so that the redactor knows them before it stores any text of the user. If the Keychain cannot be read, that is logged and the chat goes on.
- The Keychain bridge waits 60 seconds for the shell, so that the user can answer a macOS prompt. Every failure is reported as "unavailable", because the protocol server does not pass on the shell's error code.
- Error events and open approval requests are redacted again on their way to the UI. Error events may be older than the key, and approval requests do not come from the store.
- `shared` is a parameter of a turn, not of an adapter. The registry returns it next to the adapters, and the chat service passes that one value to both.
- On shutdown the providers get 2 seconds to stop their turns. Then the adapters are closed anyway, which leaves time for the store within the 5 second limit. The exit code is 0 after a clean stop and 1 after a forced one or a crash.
- The data folder is set to mode 0700 at every start, also when it is an existing folder named by `TANDEM_DATA_DIR`. It holds `tandem.db` and `worktrees`.
