# Issue 4: Claude adapter

- Claude branches a conversation only as part of a turn. `fork` returns a placeholder ref, and the first `send` on it forks with `forkSession` and returns the real ref. When the adapter has seen the parent complete a turn, the placeholder also records that point, so later turns in the parent stay out of the fork. After an app restart the adapter has not seen it, and the fork takes the parent as it is at the first send.
- No settings files are loaded. That also leaves out the repository's `CLAUDE.md`, which the SDK reads only with project settings. Managed settings set by a Mac administrator still apply.
- Only the shared MCP servers are used (`strictMcpConfig`).
- The shared skill folder is not passed to Claude yet. Repo skills belong to PRD-08.
- Turns use Claude Code's own system prompt.
- Accept-edits mode also lets Claude run simple file commands inside the working folder, such as `mkdir`, `mv` and `rm`, without asking.
- A supplied key is in the environment of the Claude process, so commands Claude runs can read it. The adapter removes the key from events, approval requests, summaries and errors.
- Keys the host inherited in its own environment are removed in the same way, by a fixed list of variable names (`INHERITED_KEYS`). Values of any length are removed, so a very short one also garbles ordinary text. For inherited headers, the whole line, the value, the token after a scheme such as `Bearer`, a decoded `Basic` password, and the value of each cookie in a `Cookie` header are removed. A few standard headers that never hold a key, such as `anthropic-beta`, are left alone.
- Redaction skips the fields that give an event its shape, such as types, statuses and ids. It covers everything inside tool input and tool output.
- A sign-in that Claude keeps in its own files or in Keychain is not known to the adapter, so it cannot be removed.
- Streamed text that could be the start of a key waits until it is clear. If the message or turn ends first, the text is shown, unless it is more than half of a key. The same rule applies to the end of every other text, so a finished message matches its deltas.
- Deleted files are not reported as `file_changed`, because only the file editing tools report a structured change.
