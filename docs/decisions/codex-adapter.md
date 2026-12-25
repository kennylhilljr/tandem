# Codex adapter

Choices made while building the Codex adapter in `host/src/adapters/codex`.

## Giving Codex a provider key

The documentation could not be read: network access to learn.chatgpt.com was denied on 2026-12-25. No supported way is therefore confirmed from the documentation, and the adapter uses the child's environment. **The smoke check must confirm that this works.**

- When the key supplier returns a key, the child gets it as `CODEX_API_KEY` and `OPENAI_API_KEY`. The installed Codex 0.178.0 program contains the message "Run `codex login` or set CODEX_API_KEY", which is a hint, not proof that `app-server` reads it.
- The adapter never calls `account/login/start` or `codex login`, which store the key.
- Codex's `shell_snapshot` feature is on by default and saves the shell environment to a file, so a child that holds a key is started with `--disable shell_snapshot`.
- Commands the agent runs do not get the key: `shell_environment_policy.exclude` names both variables. This replaces the user's own exclude list for Tandem threads.
- The key is replaced with "[key removed]" in events, approval requests and error messages. A key split across two message deltas would not be caught.
- A running child keeps the key it started with. A changed or removed key applies to the next child. Until then the exclude list above stays in place, even when the supplier no longer returns a key.
- If a saved Codex sign-in takes priority over the variables, the smoke check will show it. The next thing to try is `account/login/start` with `cli_auth_credentials_store` set to `ephemeral`, which the generated schema lists as a store that is not a file.

## Protocol

The generated schema of the installed Codex 0.178.0 (`codex app-server generate-ts`) was used to check the method names, item shapes, approval decisions and `skills/extraRoots/set`. It is a schema, not a run against the server, and no version is pinned yet, so the list in `VERSIONS.md` still stands. The smoke check must also confirm:

- The `config` keys `approvals_reviewer`, `sandbox_workspace_write.network_access`, `sandbox_workspace_write.writable_roots`, `mcp_servers.<name>`, `model_reasoning_effort` and `shell_environment_policy.exclude` take effect.
- `skills/extraRoots/set` makes the shared skills available and writes nothing to the user's configuration.

## Choices

- Every thread uses the `workspace-write` sandbox with network off and no extra writable folders, and the `on-request` approval policy, with the user as reviewer. These override the user's Codex configuration.
- The shared skill folder is set with `skills/extraRoots/set`, once per child. MCP servers are passed in the thread's `config`, so a server name may hold only letters, digits, `-` and `_`. The user's own MCP servers stay available.
- A seed is wrapped in `<context_from_earlier>` tags. It goes before the message of whichever turn carries it, including a catch-up packet on a later `send`. The `injectSeed` option uses `thread/inject_items` instead.
- `resume` only checks that the adapter is open. The next `send` calls `thread/resume`, because only it has the folder and shared context to load the thread with.
- A fork of a thread this child has loaded keeps its settings. Otherwise the next `send` resumes the fork with them.
- An approval that arrives for no running turn is declined.
- An interrupted or cancelled turn ends when Codex reports it, or after 5 seconds. If Codex refuses the interrupt, the turn goes on and `interrupt` rejects.
- `summarize` uses Codex's default model unless `summaryModel` is set. It has a read-only sandbox, but Codex offers no switch that removes every tool, so it can still read files. Its thread stays in Codex's history.
- `skills/extraRoots/set` was added to the types in `protocol.ts`.
