# Decisions

This file records where the approved design in `docs/prd` and `docs/goals` contradicts itself or leaves a gap, and how the build settles each case. The approved documents are never edited. Each entry can be changed later.

## Where later decisions go

Each later issue records its own decisions in `docs/decisions/<issue-key>.md`, where `<issue-key>` names the issue, for example `docs/decisions/issue-12.md`. One file per issue means two branches never edit the same file. Read this file and that folder before making a choice. A later entry that replaces an earlier one says which entry it replaces. The file name must pass `tools/check-names.sh`.

## Contradictions and resolutions

| # | Contradiction | Resolution |
|---|---|---|
| 1 | The parent PRD build order starts with the adapters (M0). Goal 1 starts with the project skeleton. | Build the skeleton first, then M0 onward. The adapters need a project to live in. |
| 2 | Parent section 8 removes a deleted chat's events. `AGENTS.md` and section 7 say events are never deleted. | Deleting a chat marks it deleted and hides it. Its event rows stay. The worktree is removed after confirmation and the branch is archived first. |
| 3 | PRD-04 lists writing the divider before starting the incoming provider, and also says no divider is written if that provider fails to start. | Start or resume the incoming provider first. Close the old segment and append the divider only after that succeeds. |
| 4 | TDM-SEC-002 allows outbound connections only from the two adapters, while section 8 lets agent commands use the network after approval and lists `git push` and pull requests. | TDM-SEC-002 covers Tandem's own modules. Commands run by an agent or by git after a recorded approval are user actions and are logged. |
| 5 | Goals ask for every choice in `docs/decisions.md`, while parallel issues editing one file would conflict. | Use the per-issue files described above. This file holds the design-level entries. |
| 6 | A race "Keep" merges into the chat's branch in TDM-RACE-002 and PRD-07, but section 8 names the chat's base branch. | Keep merges into the chat's branch and still needs a recorded approval. Merging into the base branch needs its own approval. |

## Assumptions

- The UI cannot open a socket or pipe itself, so the shell relays requests and events between the webview and the agent host over the host's stdio.
- The agent host runs on the Node already on the Mac, version 22.13 or later. That version has `node:sqlite` without a flag, so no SQLite package is declared. The app does not bundle Node.
- The Keychain bridge in the shell is for Tandem's own provider keys. The "Denied" rule in section 8 is about agent actions, which never reach that bridge.
- Provider config folders are off limits to agent actions. The vendor SDK and binary still read and write their own files when an adapter runs them. Tandem itself does not read them.
- A reviewer segment has its own provider session and does not change the chat's current provider.
- Provider-specific choices, such as how Codex is seeded with a packet or which model summarizes, live inside the adapters so the chat service never branches on provider name.

## Project setup

- `tools/check-names.sh` matches banned words anywhere in a path, ignoring case. This also rejects words such as "author". It checks tracked files and new files that are not ignored.
- `tools/setup.sh` and `tools/ci.sh` look in `~/.cargo/bin` when `cargo` is not on `PATH`.
- When an x86_64 Rust toolchain runs on Apple silicon and the Command Line Tools are arm64 only, `tools/ci.sh` starts the C compiler and archiver natively. Installing the arm64 Rust toolchain removes the need, and also makes the app build for arm64. This workaround covers `tools/ci.sh` only, so `tauri dev` and `tauri build` still need the arm64 toolchain on such a Mac.
- `host/tsconfig.json` type checks sources and tests. `host/tsconfig.build.json` compiles only `host/src`, so the output is `host/dist/main.js`.
- TypeScript stays on 5.9 and jsdom on 27, which support Node 22.13.
- The content security policy allows only the app itself and Tauri's `ipc:` scheme. It targets macOS only, as the design does.
