# Tandem

One Mac app that runs both Claude and Codex as coding agents: one chat list, one provider toggle that follows the open chat, and chats that can move between providers without losing history. "Tandem" is a working name.

## Status

Goal 1 (milestones M0 to M3 of the parent PRD) is built: the app window, the agent host, one chat list per project, the provider toggle, moving a chat between providers with a handoff or catch-up packet, a git worktree per chat, and optional provider keys in Keychain.

It is tested with fake providers and a fake Keychain. This repository records no run against the real Claude or Codex, so treat that as unconfirmed until the [owner checks](#owner-checks) are done.

Tandem drives each agent only through its vendor's published headless interface (the Claude Agent SDK and `codex app-server`). It does not modify, repackage, or script the vendor desktop apps.

## What you need

- macOS. Apple silicon is the target machine.
- Node 22.13 or later. The app does not include Node.
- Rust with `cargo`, and the Xcode Command Line Tools.
- Git.
- For Codex chats, the `codex` program. Tandem looks on `PATH`, then in `/opt/homebrew/bin` and `/usr/local/bin`. Set `TANDEM_CODEX` to use another path.
- A sign-in for each provider you use: the one already on the Mac, or an API key saved under `Providers` in the app. Claude's program comes with its SDK, so it needs no separate download.

## Set up dependencies

```sh
bash tools/setup.sh
```

This downloads the npm packages and Rust crates. It is the only script that downloads dependencies. The checks and the app build work offline once it has run.

## Run in development

```sh
npm run dev
```

This builds the agent host, starts the UI dev server, and opens the window. Restart it after changing the host.

## Run the checks

```sh
bash tools/ci.sh
```

It checks file names, type checks, runs the host and UI tests, builds both, and runs `cargo test`. It stops at the first failure and never contacts a provider. One host test fails unless each goal 1 requirement ID is cited by another test.

## Build the app

```sh
bash tools/build-app.sh
```

The app is written to `src-tauri/target/release/bundle/macos/Tandem.app`. It holds the UI, the agent host, and the Claude Agent SDK with its program. It does not hold Node or Codex, and it is not signed. It is built for the processor your Node and Rust toolchains target.

An app opened from Finder looks for Node in `/opt/homebrew/bin/node`, `/usr/local/bin/node`, and then its own `PATH`. It does not see your shell's settings, so a Node installed only through a version manager is not found.

## Check the real providers

```sh
bash tools/smoke.sh [--yes] [--api-key]
```

This is the one script that talks to the real Claude and Codex. It asks first, unless you pass `--yes`, then runs six short turns in a temporary git repository: a prompt and a resume for each provider, and two ways of seeding context for Codex. **It may cost money**, on your subscription or on your API keys.

By default it uses the sign-in already on the Mac and ignores API key variables. With `--api-key` it uses `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` from the environment. It does not read the keys saved in the app. `--help` shows the options and contacts nobody.

## Where data is kept

- `~/Library/Application Support/Tandem`, or the folder named by `TANDEM_DATA_DIR`:
  - `tandem.db`, the projects, chats, transcripts and packets.
  - `worktrees/<project id>/<chat id>`, one git worktree for each chat.
  - `host.log` and `host.log.1`, the agent host's log.
- In your repository, each chat has the branch `tandem/<chat id>` and the ref `refs/tandem/base/<chat id>`.
- Keys you save in the app are in the macOS Keychain under the service `Tandem`.
- Claude and Codex also keep their own conversation history and sign-in in their own folders.

## What is not built yet

- The approval gate with its rules and per-project overrides, and the audit log. For now each request a provider raises is asked in the chat. Claude edits files, and runs simple file commands such as `rm`, inside the chat's worktree without asking.
- Handoff review and race mode.
- ctxd, shared MCP server configuration, repo skills, and the local dispatch endpoint.
- Deleting or archiving a chat in the app.
- Loading the repository's `CLAUDE.md` or your Claude settings files in Claude turns.
- A pinned Codex version.
- A signed app, or one that includes Node and Codex.

## Owner checks

These need a person, and have not been done by the build.

- [ ] Run `bash tools/smoke.sh` with real sign-ins. It may cost money. Record the Codex version it prints in [host/src/adapters/VERSIONS.md](host/src/adapters/VERSIONS.md).
- [ ] Decide between subscription sign-in and API keys. A key given to Claude can be read by the commands Claude runs. See the Claude and Codex adapter sections of [docs/decisions.md](docs/decisions.md).
- [ ] Try the built app by hand: add a repository, start a chat on each provider, move one to the other and back, stop a turn, and quit and reopen.

## Documents

- Parent PRD: [docs/prd/PRD-v1.md](docs/prd/PRD-v1.md)
- Component PRDs: [docs/prd/components](docs/prd/components)
- Build goals: [docs/goals](docs/goals)
- Decisions made during the build: [docs/decisions.md](docs/decisions.md)
- Rules for agents: [AGENTS.md](AGENTS.md)
