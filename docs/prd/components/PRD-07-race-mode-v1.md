# PRD-07 Race mode (v1)

Parent: [PRD-v1](../PRD-v1.md). Status: approved 2026-12-24. Requirements: TDM-RACE-001, TDM-RACE-002. See parent section 5.5.

## Scope

- "Race" sends one prompt to both providers, each in its own worktree from the same base commit.
- Two-column live view, then a side-by-side diff of the two lanes.
- "Keep" merges the chosen lane into the chat's branch after approval and archives the other lane under an archive ref. The chat continues on the kept provider.

## Rules

- A lane that fails does not cancel the other.
- Nothing is deleted; the losing lane stays reachable.
- A race cannot start while the chat has a running turn.
