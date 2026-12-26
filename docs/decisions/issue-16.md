# Issue 16: Keychain bridge in the shell

- Keys are generic passwords in the user's Keychain under the service name `Tandem`, with the account `claude` or `codex`. The account is a Rust enum, so a store cannot be asked for any other item.
- This replaces the entry in `issue-15.md` that every Keychain request is answered `not_available`.
- Failures have the codes `denied`, `locked` and `unavailable`, the same words the host uses. Another account, an unknown action, or a missing or empty key is `invalid_request`. The messages are fixed text and never quote the request.
- Keychain calls run one at a time, in the order asked, on one thread of their own. A set is therefore never overtaken by a later get, and macOS shows one prompt at a time. While a prompt is open, later Keychain requests wait, and the host's 60 second limit still applies to each.
- A call the host has given up on is still carried out once the user answers the prompt. Its reply is ignored by the host.
- A reply goes only to the host process that asked. Each host counts its request ids from 1, so a restarted host could otherwise take a late reply for its own.
- A stored key that is not valid UTF-8 is reported as `unavailable`.
- `host/vitest.config.ts` gives a poll 15 seconds and a test 30 seconds. Many host tests run real git, and the default poll limit of 1 second failed a check on a busy machine. No assertion changed.
