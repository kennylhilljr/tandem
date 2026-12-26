# Issue 15: agent host sidecar

- The log is `host.log` in the folder the host uses for its store (`TANDEM_DATA_DIR`, or `~/Library/Application Support/Tandem`). At 1 MB it moves to `host.log.1`, so the two files stay within 2 MB.
- A `TANDEM_NODE` that is not an executable file is passed over, and the search goes on.
- The host is `ready` when it answers a `projects.list` request that the shell sends with the id `tandem-shell-ready`. The webview cannot use that id.
- Restart delays start at half a second and double with each failure in the last minute. Any exit that the shell did not ask for counts, also with exit code 0. After the fifth the host stays stopped until the app is reopened.
- The host runs in its own process group. The group is killed when the host exits, so that provider processes are not left behind. A process that starts a group of its own is out of reach.
- Until the Keychain bridge is built, every Keychain request is answered `not_available`. The host then refuses requests that write text, with `keychain_failed`, as issue 14 describes.
- A built app carries `host/dist`, `host/package.json` and the Claude Agent SDK package. It does not carry the SDK's native Claude Code program (about 340 MB, one per processor type), so Claude turns do not work in a built app yet. Packaging it is left to a later issue.
- A development build leaves the resources out, so that `cargo test` works before the host is built.
- When the shell gives up on the host, the window shows its message in place of the general "The agent host has stopped."
- The messages between the shell and the window follow issue 15, which replaces "What the shell must provide" in `issue-17.md`. `host_send` takes one argument, `line`, a request as JSON text. `host-message` carries one line of JSON text. `host-status` carries `{ "state": "starting" }`, `{ "state": "ready" }` or `{ "state": "failed", "message": ... }`. Only `ui/src/host/tauri-transport.ts` and `ui/src/host/shell-status.ts` know this.
- The UI client still knows only `ready` and `stopped`. A failed host is `stopped`, and so is one that starts again after it ran, because its open requests are lost. The first start is not.
- `.cargo/config.toml` starts the C compiler and archiver through `tools/native` for the x86_64 macOS target, so a plain `cargo test` from the repository also links with an x86_64 Rust toolchain on Apple silicon. This replaces the statement in `docs/decisions.md` that the workaround covers `tools/ci.sh` only. `tools/ci.sh` keeps its own copy, which takes precedence there. Other targets are not affected.
- Up to 16 MB of requests may wait for a host that is slow to read. After that `host_send` fails at once with "the agent host is busy". Keychain replies have 1 MB more, so requests cannot crowd them out. A reply that does not fit is dropped, and the host's own time limit ends its wait.
- `starting` is reported once before the first start and again only after `ready`. Restarts before the host is ready do not repeat it, because the status has not changed.
- The window asks `host_status` once its listeners are in place, and holds its requests until the answer. If the host was already ready, the next `starting` is a restart and ends the open requests. A status event that arrives before the answer wins over it.
