# Issue 2: outbound connection scan

Choices made while building the TDM-SEC-002 source scan in `host/test/security`.

- JavaScript and TypeScript are parsed with the TypeScript compiler, already a development dependency, so comments and strings are not mistaken for code. Rust has its comments and strings removed before matching.
- Outside the adapters, the host may not import a module whose name is computed, because the scan cannot check it.
- Type annotations such as `typeof fetch` are allowed. A type import from a banned module is not.
- The UI may not import the listed network modules or the Tauri HTTP, WebSocket, or upload plugins, in addition to the banned globals.
- The content security policy must set `default-src` and `form-action`, and may name only quoted keywords and the `ipc:`, `data:`, `blob:`, and `asset:` schemes.
- Files named `*.test.*` inside a source folder count as tests and are not scanned.
- The scan catches ordinary code, not code written to hide a connection, and does not look inside dependencies.
