# PRD-06 Handoff review (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-REV-001. See parent section 5.4.

## Scope

- "Send for review" on a chat creates a reviewer segment on the other provider with its own session reference.
- The reviewer is given the task statement, the diff against the chat's base, and a reviewer persona file from the repo (`.tandem/personas/reviewer.md`, with a built-in default).
- Findings return to the author chat as a review block with per-finding "address" and "dismiss" actions.

## Rules

- The reviewer never receives the author's reasoning or transcript.
- The reviewer works read-only in the author's worktree.
- The list badge shows both providers and which is active.
