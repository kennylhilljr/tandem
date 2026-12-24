# PRD-08 Context, skills, dispatch (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-CTX-001, TDM-DSP-001. See parent sections 5.6 and 6.3.

## Scope

- Per-project MCP server list, with ctxd as the first entry, passed identically to both adapters.
- Repo skills: Markdown skills in the project repo are made available to both providers; where one provider cannot run a skill, the chat offers to run that step on the other.
- Dispatch endpoint: a Unix socket, off by default, accepting "create chat" and "send message".

## Rules

- With dispatch off, the socket does not exist.
- Dispatch calls go through the same approval gate as the UI.
- Project and pool names from ctxd are never written to the repository, logs, or test fixtures; use invented examples.
