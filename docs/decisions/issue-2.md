# Issue 2: outbound connection scan

Choices made while building the TDM-SEC-002 source scan in `host/test/security`.

- JavaScript and TypeScript are parsed with the TypeScript compiler, already a development dependency, so comments and strings are not mistaken for code. Rust has its comments and strings removed before matching.
- Outside the adapters, the host may not import a module whose name is computed, because the scan cannot check it.
- Type annotations such as `typeof fetch` are allowed. A type import from a banned module is not.
- Outside the adapters, host code may import only relative files, Node builtins, and packages listed in `HOST_PACKAGES`, which is empty today. This covers every vendor SDK.
- The shell may depend only on the crates listed in `SHELL_CRATES`. A new crate is added there once it is known to open no connection.
- A local function or variable named like a banned global is allowed.
- The UI may not import the listed network modules or the Tauri HTTP, WebSocket, or upload plugins, in addition to the banned globals.
- The content security policy must set `default-src` and `form-action`, and may name only quoted keywords and the `ipc:`, `data:`, `blob:`, and `asset:` schemes.
- Files named `*.test.*` or `*.spec.*`, and folders named `__tests__` or `__mocks__`, count as tests and are not scanned.
- The scan catches ordinary code, not code written to hide a connection, and does not look inside dependencies.
