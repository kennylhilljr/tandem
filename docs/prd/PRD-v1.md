# Tandem: one Mac app for Claude and Codex (parent PRD v1)

Status: approved by the owner on 2026-12-24. Component PRDs live in `docs/prd/components` and reference the requirement IDs in section 7.

## 1. Intent and why

Tandem is one Mac app that runs both Claude and Codex as coding agents, so work no longer splits across two desktop apps with two chat histories. "Tandem" is a working name.

Every chat lives in one list regardless of which agent runs it. A single toggle sets the provider, the toggle follows whichever chat is open, and any chat can be moved to the other provider without losing its history. On top of that sit handoff review, race mode, shared context through ctxd, shared repo-defined skills, and approval gates.

The why: both agents are used daily, each has strengths, and the cost of switching between them is lost context and duplicated setup. Tandem makes the provider a property of a chat that can change, instead of a separate application.

## 2. Goals, non-goals, anti-goals

Goals

- One chat list for every chat, whichever provider runs it.
- One provider toggle (Claude or Codex) that follows the open chat and can move a chat to the other provider.
- Handoff review: send a chat's work to the other agent as a distinct reviewer role in its own session.
- Race mode: the same task to both agents in separate git worktrees, with a side-by-side diff and a keep-one decision.
- Shared context through ctxd and shared Markdown skills defined in the repo, so neither agent starts cold.
- Approval gates and an attributable audit log for merges, deletions, and anything outside the worktree.
- Local-first: no hosted backend, secrets in Keychain.

Non-goals for v1

- Replacing the ECC + OpenClaw orchestrator. Tandem exposes a local dispatch hook so an orchestrator can drive it later.
- Providers beyond Claude and Codex. The adapter boundary allows more later.
- Windows, Linux, mobile, or multi-user use.
- Importing existing chat history from the two vendor desktop apps.

Anti-goals: these make Tandem a failure even if it works

- Any modification, repackaging, or UI scripting of the vendor desktop apps.
- A chat that silently loses context when its provider changes.
- An agent action that merges, deletes, or pushes without a recorded approval.
- Credentials, repo names, or chat content leaving the machine other than to the provider that is running that chat.

## 3. Constraints

Tandem drives each agent only through its vendor's published headless interface.

| Area | Claude | Codex |
|---|---|---|
| Interface | Claude Agent SDK for TypeScript, `query()` | `codex app-server`, JSON-RPC over stdio (JSONL) |
| Conversation unit | Session, identified by `session_id` | Thread, containing turns |
| Continue | `resume: <session_id>` | `thread/resume` |
| Branch | `forkSession: true` | `thread/fork` |
| Send work | A new `query()` call | `turn/start`, stop with `turn/interrupt` |
| Approvals | Handled in-loop during the `query()` call | Server requests `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` |
| History on disk | `~/.claude/projects/<encoded-cwd>/*.jsonl`, `listSessions()`, `getSessionMessages()` | Stored by app-server, listed with `thread/list` |
| Seeding context | Pass prior results into a fresh session's prompt | `thread/inject_items` appends history items without starting a turn |

Sources, read 2026-12-24: https://code.claude.com/docs/en/agent-sdk/sessions and https://learn.chatgpt.com/docs/app-server.md

- Use stdio for Codex. The app-server WebSocket transport is documented as experimental and unsupported.
- Pin versions. The Codex protocol schema is generated per installed version (`codex app-server generate-ts`), and the Claude SDK removed its V2 session API in 0.3.142. Each adapter is built against a pinned version and regenerated on upgrade.
- Sessions hold conversation, not files. Neither provider's resume restores the working tree, so Tandem owns worktrees and git state.
- Target machine: MacBook Air M2, 24 GB, macOS only.
- Repos live under `~/Documents/GitHub`.

Open question, sign-in: which sign-in each interface permits for a personal tool (existing subscription login versus an API key) is not confirmed. The owner-run smoke check settles it; the fallback is an API key per provider stored in Keychain.

## 4. Approaches

Picked: A. The owner approved it on 2026-12-24.

| Approach | What it is | Trade-off | Verdict |
|---|---|---|---|
| A. Tauri shell + local agent host | TypeScript UI in a small Rust shell; a Node sidecar runs the Claude Agent SDK and spawns `codex app-server` | Light on memory; needs a sidecar because the Claude SDK is a Node package | Picked |
| B. Electron app | Same adapters, one Node runtime, no sidecar | Simplest build, heavier at rest | Fallback if the sidecar proves painful |
| C. Script the two vendor apps | Drive the desktop apps through UI automation | Fragile, cannot unify history, works against the vendors' products | Rejected |
| D. Extend the orchestrator UI | Add chat to the orchestrator | Couples interactive chat to a batch orchestrator mid-migration | Rejected for v1 |

## 5. Experience

The window has three parts: a project and chat list on the left, the open chat in the middle, and a provider toggle in the composer.

```
+----------------------+---------------------------------------------+
| Projects             |  Fix flaky replication test        [Codex]  |
|  > example-repo      |---------------------------------------------|
|  > another-repo      |  You: the test fails 1 in 5 runs ...        |
|                      |  Claude: found a race in ...                |
| Chats (all)          |  ----- moved to Codex, 12:41 -----          |
|  * Fix flaky test  X |  Codex: reproduced, patch in worktree ...   |
|    Add export cmd  C |                                             |
|    Review PR 41  C>X |  [ approval needed: run test suite ]        |
|    Race: parser  C|X |---------------------------------------------|
|                      |  ( Claude | *Codex* )   Message ...   Send  |
+----------------------+---------------------------------------------+
 C = Claude, X = Codex, C>X = Claude's work under Codex review
```

### 5.1 One chat list

- Every chat appears in one list per project, newest activity first, with a badge for the provider currently assigned to it.
- A running chat shows a live indicator on the badge of the provider doing the work. In a handoff review or a race, the badge shows both providers and which one is active.
- The list can be searched and filtered by provider, but the default view is always all chats.

### 5.2 The provider toggle

- The composer has one two-position toggle: Claude or Codex.
- New chat: the toggle position decides which provider starts it. The last position used is remembered per project.
- Opening an existing chat: the toggle moves by itself to that chat's current provider. Selecting chats in the list never changes any chat's provider.
- Flipping the toggle inside an open chat moves that chat to the other provider. The move takes effect on the next message sent, and a pending chip in the composer says so until then. Flipping back before sending cancels it.

### 5.3 Moving a chat to the other provider

- The transcript stays whole. A divider records the move, the time, and who made it.
- The incoming provider receives a handoff packet: a summary of the chat so far, the most recent turns verbatim, the current git state of the chat's worktree, and the chat's ctxd context. The packet is visible from the divider.
- A chat can move back. The original provider's own session is resumed and given a catch-up packet covering only what happened while it was away.
- A move is blocked while a turn is running. The toggle offers two choices: move when this turn finishes, or stop the turn and move now.
- Pending approvals are resolved or cancelled before a move completes; an approval never carries across providers.

### 5.4 Handoff review

"Send for review" opens a linked reviewer session on the other provider, in its own session with a reviewer role loaded from the repo's persona files. The reviewer gets the diff and the task statement, not the author's reasoning. Findings come back into the original chat as a review block.

### 5.5 Race mode

"Race" sends one prompt to both providers, each in its own git worktree off the same base commit. The chat shows two columns while they run, then a side-by-side diff. "Keep" on one merges that worktree's branch into the chat's branch after approval and archives the other; the chat continues with the kept provider.

### 5.6 Shared context and skills

Both providers start with the same ctxd MCP connection and the same repo-defined Markdown skills. Where a provider cannot run a given skill, the chat offers to run that step on the other provider.

## 6. Architecture

Tandem, not either provider, is the system of record for a chat: it keeps the canonical transcript and treats each provider session as a replaceable worker attached to it.

```
App window (Tauri webview): chat list, chat view, provider toggle, diff and race view
        |
Agent host (local Node sidecar)
  Chat service | Handoff builder | Worktree manager | Approval gate
  Local state on this Mac: SQLite store, git worktrees, ctxd over MCP, Keychain
  Claude adapter                    Codex adapter
        |                                 |
     Claude                             Codex        (the only two links that leave the Mac)
```

### 6.1 Provider adapter contract

| Operation | Meaning | Claude adapter | Codex adapter |
|---|---|---|---|
| `start(cwd, seed)` | New provider session in a worktree, optionally seeded with a handoff packet | `query()` with the packet in the first prompt | `thread/start`, then seed with `thread/inject_items` or the first turn |
| `send(ref, message)` | Run one turn, streaming normalized events | `query()` with `resume` | `turn/start` |
| `interrupt(ref)` | Stop the running turn | Abort the running `query()` | `turn/interrupt` |
| `resume(ref)` | Reattach after an app restart | `resume: session_id` | `thread/resume` |
| `fork(ref)` | Branch the conversation | `forkSession: true` | `thread/fork` |
| `onApproval(request)` | Surface a permission request to the approval gate and return the decision | In-loop permission handling | Answer the `requestApproval` server request |

### 6.2 Normalized events

`message_delta`, `message_done`, `tool_started`, `tool_finished`, `file_changed`, `approval_requested`, `turn_done`, `error`. The transcript stores these events, so a chat renders the same way whichever provider produced it. The raw provider payload is kept alongside each event.

### 6.3 Process model

- The Rust shell owns the window, Keychain access, and the lifecycle of the sidecar.
- The sidecar runs one long-lived `codex app-server` child process and issues Claude `query()` calls on demand.
- Each chat has one git worktree under a Tandem-managed directory outside the repo; a race adds one worktree per lane.
- A local-only dispatch endpoint (Unix socket) accepts "create chat" and "send message" calls. It is off by default.

## 7. Data model and requirements

A chat is one transcript with one or more provider segments; changing provider adds a segment, it never creates a new chat.

| Entity | Holds | Notes |
|---|---|---|
| Project | Name, repo path, default provider, ctxd settings | |
| Chat | Title, project, current provider, status, worktree, branch | Status: idle, running, awaiting approval, moving |
| Segment | Chat, provider, provider session reference, start and end event | The Claude `session_id` or Codex thread ID lives here |
| Event | Chat, segment, sequence number, type, normalized body, raw payload | Append-only |
| Handoff packet | From segment, to segment, summary, verbatim turns, git state, ctxd references | Stored so a move can be inspected later |
| Review | Author chat, reviewer segment, diff reference, findings | |
| Race | Chat, base commit, lanes (provider, worktree, segment), kept lane | Losing lane is archived, not deleted |
| Approval | Chat, event, action, decision, decided by, time | Feeds the audit log |

Storage is a single SQLite file in the app's Application Support folder.

| ID | Requirement | Acceptance check |
|---|---|---|
| TDM-CHAT-001 | All chats in a project appear in one list regardless of provider | A Claude chat and a Codex chat created in the same project both show in the default list |
| TDM-CHAT-002 | Each list row shows the chat's current provider and a live indicator while it runs | Starting a turn lights the indicator on the right provider badge within one second |
| TDM-TOG-001 | The toggle sets the provider for a new chat | New chat with the toggle on Codex creates a Codex segment |
| TDM-TOG-002 | Opening a chat moves the toggle to that chat's provider without changing any chat | Clicking between a Claude chat and a Codex chat flips the toggle each time and writes no events |
| TDM-TOG-003 | Flipping the toggle in an open chat stages a provider move that applies on the next send and can be cancelled | Flip, then flip back before sending: no segment is created |
| TDM-MOVE-001 | A provider move preserves the full transcript and inserts a divider event | Events before the move are identical after it |
| TDM-MOVE-002 | The incoming provider is seeded with a stored, inspectable handoff packet | The packet passed to the new adapter contains a decision made before the move |
| TDM-MOVE-003 | Moving back resumes the earlier provider session with a catch-up packet | The earlier session reference is reused, not replaced |
| TDM-MOVE-004 | A move cannot interleave with a running turn or a pending approval | Flipping mid-turn offers "after this turn" or "stop and move" and nothing else |
| TDM-REV-001 | Handoff review runs on the other provider in a separate session with a reviewer role | Reviewer segment has a different session reference and the persona file loaded |
| TDM-RACE-001 | Race mode runs both providers in separate worktrees from one base commit | Two worktrees exist with the same merge base |
| TDM-RACE-002 | Keeping a lane merges it after approval and archives the other | The losing branch still exists under an archive ref |
| TDM-CTX-001 | Both providers start with the same ctxd MCP connection and repo skills | Each adapter is started with the same MCP and skill configuration |
| TDM-APR-001 | Merge, delete, push, and any write outside the chat's worktree require a recorded approval | Denying the approval leaves the repo unchanged and logs the denial |
| TDM-AUD-001 | Every agent action and approval is attributable to a chat, segment, and provider | The audit view can filter by provider and export to a file |
| TDM-SEC-001 | Secrets are stored only in Keychain and never in SQLite, logs, or events | A search of the data folder for a test key finds nothing |
| TDM-SEC-002 | The only outbound connections are from the two adapters to their providers | No other module opens a network connection |
| TDM-DSP-001 | A local dispatch endpoint can create a chat and send a message, and is off by default | With it off, the socket does not exist |

## 8. Approval gates, audit, and security

Agents work freely inside their chat's worktree and need a recorded human approval for anything that leaves it.

| Action | Default |
|---|---|
| Read and edit files inside the chat's worktree | Allowed |
| Run commands inside the worktree (tests, builds, linters) | Allowed, logged |
| Network access by a command | Ask |
| Write or delete outside the worktree | Ask |
| Merge into the chat's base branch, including a race "Keep" | Ask |
| `git push`, opening a pull request, deleting a branch | Ask |
| Anything touching Keychain, `~/.ssh`, or provider config folders | Denied |

- Provider permission requests from both adapters funnel into the one approval gate.
- Each provider is started in its most restrictive practical sandbox mode, with Tandem's gate as the single place approvals are granted.
- Per-project overrides can loosen "Ask" to "Allowed" for a named action; nothing can loosen "Denied".
- The audit log is append-only, stored locally, and exportable.
- Deleting a chat removes its events and worktree only after confirmation, and archives its branch first.
- No telemetry. No update check without consent.

## 9. Component PRDs and build order

| Child PRD | Covers | Requirements |
|---|---|---|
| [PRD-01](components/PRD-01-shell-and-agent-host-v1.md) | Tauri shell, sidecar lifecycle, SQLite store, Keychain | TDM-SEC-001, TDM-SEC-002 |
| [PRD-02](components/PRD-02-provider-adapters-v1.md) | Adapter contract, both adapters, normalized events | TDM-CTX-001 |
| [PRD-03](components/PRD-03-unified-chat-v1.md) | Chat list, chat view, provider toggle | TDM-CHAT-001, TDM-CHAT-002, TDM-TOG-001 to 003 |
| [PRD-04](components/PRD-04-provider-move-v1.md) | Segments, handoff and catch-up packets, move rules | TDM-MOVE-001 to 004 |
| [PRD-05](components/PRD-05-worktrees-and-approvals-v1.md) | Worktree manager, approval gate, audit log | TDM-APR-001, TDM-AUD-001 |
| [PRD-06](components/PRD-06-handoff-review-v1.md) | Reviewer sessions, persona loading, review blocks | TDM-REV-001 |
| [PRD-07](components/PRD-07-race-mode-v1.md) | Lanes, side-by-side diff, keep and archive | TDM-RACE-001, TDM-RACE-002 |
| [PRD-08](components/PRD-08-context-skills-dispatch-v1.md) | ctxd connection, repo skills, dispatch endpoint | TDM-CTX-001, TDM-DSP-001 |

Build order

1. M0 Adapter proof. Both adapters behind the contract, fake adapters for tests, and an owner-run smoke script against the real providers.
2. M1 One provider end to end. Shell, agent host, store, a single chat view with streaming.
3. M2 Unified chat. One chat list, provider toggle with auto-follow.
4. M3 Provider move. Segments, handoff and catch-up packets, move rules.
5. M4 Approvals and audit.
6. M5 Handoff review and race mode.
7. M6 Context, skills, dispatch.

M2 plus M3 is the first version that delivers the core ask.

## 10. Calls made in this spec, and what is left to the builder

Calls the spec author made that the owner approved as part of this document

- The working name "Tandem" and the requirement prefix TDM.
- Tauri with a Node sidecar; Electron is the fallback.
- A provider move takes effect on the next message, and flipping back before sending cancels it.
- Selecting a chat never changes its provider; only flipping the toggle inside an open chat does.
- A move is blocked mid-turn and offers "after this turn" or "stop and move".
- The handoff packet is a summary plus recent turns, git state, and ctxd references, instead of a replay of the full transcript.
- One worktree per chat, kept outside the repo.
- The reviewer sees the diff and the task, not the author's reasoning.
- The approval defaults in section 8.
- v1 does not import history from the vendor desktop apps.

Open questions

- Which sign-in each provider interface permits for a personal tool.
- Whether `thread/inject_items` or a first-turn prompt is the more reliable way to seed a Codex handoff packet.

Left to the builder

- UI component library and visual design within the layout in section 5.
- SQLite schema details and migration tooling.
- The summarizer used to build handoff packets, including which model writes it (cheapest adequate by default).
- How many recent turns go into a packet verbatim.
- Test harness and fixtures for both adapters.
