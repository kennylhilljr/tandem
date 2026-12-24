# Issue 3: adapter contract, normalized events and fake adapters

- An approval decision of "deny" refuses the action and the turn goes on. "cancel" also stops the turn, which ends as interrupted.
- A failed turn ends with `error` only. `turn_done` reports "completed" or "interrupted".
- An approval request is a command, a file change, or another tool.
- `send` returns the ref to use from then on. `resume` returns nothing and `fork` returns the new ref.
- An MCP server entry is a command or a URL, with no environment values or headers, so no key can be placed in it. Add fields when a server needs them.
