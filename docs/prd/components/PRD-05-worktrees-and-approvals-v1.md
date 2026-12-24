# PRD-05 Worktrees and approvals (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-APR-001, TDM-AUD-001. See parent section 8.

## Scope

- Worktree manager: one git worktree and branch per chat under a Tandem-managed folder outside the repo; create, reuse, archive.
- Approval gate: one queue for permission requests from both adapters and from Tandem's own actions (merge, push, delete, write outside the worktree), using the defaults in parent section 8.
- Audit log: append-only record of every agent action and approval with chat, segment, provider, action, decision, and time; a view with a provider filter and export to a file.

## Rules

- A denied approval leaves the repo unchanged and is logged.
- Per-project overrides can loosen "Ask" to "Allowed"; nothing loosens "Denied".
- Deleting a chat archives its branch first and needs confirmation.
