# Local protocol

Choices made while building `host/src/protocol` (issue 13).

- The host package is now named `@tandem/host`, because `@tandem/host/protocol` cannot resolve to a package named `host`. `package-lock.json` changes with it. `--workspace host` still works, because it matches the folder.
- The `./protocol` export has only a `types` condition, so a value import of it fails.
- Every message is an object with a `kind`. A push also has a `type`: `event_added` with `event`, or `chat_changed` with `chat`.
- Method names are the keys of `HostApi`. Params the method does not list are refused.
- Events sent to the UI leave out the raw provider payload.
- `packets.get` takes the chat and the segment the packet seeded, and returns null if there is none.
- An implementation throws `HostError` to show the user a message, with the code `failed`. Other errors, and every `keys.set` failure, are reported without their text.
- The 8 MB limit counts the bytes of a line without its newline. A last line with no newline is dropped.
- The server never answers a `keychain_response`. A Keychain request waits until the shell replies or the input closes.
- `serveStdio` keeps stdout for protocol lines and sends any other write to it, such as `console.log`, to stderr. The entry point does not call it yet.
