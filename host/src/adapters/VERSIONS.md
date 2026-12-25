# Pinned provider versions

Each adapter is built against a pinned version. Update this file when a version changes.

## Claude

Claude Agent SDK for TypeScript, `@anthropic-ai/claude-agent-sdk`, version 0.3.358, pinned in `host/package.json`.

## Codex

The protocol types in `codex/protocol.ts` are hand-written and no Codex version is pinned yet. They were not generated with `codex app-server generate-ts`. The documentation at https://learn.chatgpt.com/docs/app-server.md could not be reached when they were written on 2026-12-25. The method names `thread/start`, `thread/resume`, `thread/fork`, `thread/inject_items`, `turn/start`, `turn/interrupt` and the two `requestApproval` requests come from parent PRD section 3. Everything else is from general knowledge of the protocol and is uncertain.

The smoke check must confirm these against the installed version, then record that version here:

- The `codex app-server` command speaks one JSON object per line on stdio, without a `jsonrpc` field.
- A response carries exactly one of `result` and `error`, and an error has an integer `code` and a text `message`. Anything else is skipped, and its request keeps waiting.
- `initialize` takes `clientInfo` (`name`, `title`, `version`), and is followed by the `initialized` notification.
- `thread/start`, `thread/resume` and `thread/fork` take `cwd`, `model`, `approvalPolicy`, `sandbox` and `config`, and return `thread.id`. Resume and fork take `threadId`.
- The values of `approvalPolicy` (`untrusted`, `on-request`, `never`) and `sandbox` (`read-only`, `workspace-write`, `danger-full-access`).
- `thread/inject_items` takes `threadId` and `items` in the Responses API message shape.
- `turn/start` takes `threadId`, `input` (`type: "text"`), `cwd` and `approvalPolicy`, and returns `turn` (`id`, `status`, `error`). `turn/interrupt` takes `threadId` and `turnId`.
- The notifications `turn/started`, `turn/completed`, `item/started`, `item/completed`, `item/agentMessage/delta` and `item/commandExecution/outputDelta`, and their fields.
- The item types `agentMessage`, `commandExecution` and `fileChange`, their fields and status values.
- The approval requests carry `threadId`, `turnId`, `itemId` and `reason` (commands also `command` and `cwd`), and are answered with `decision`: `accept`, `decline` or `cancel`.
