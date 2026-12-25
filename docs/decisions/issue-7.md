# Smoke script

Choices made while building `tools/smoke.sh` and `host/src/adapters/smoke.ts` (issue 7).

- Without `--api-key`, the runner removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` and `CODEX_API_KEY` from its environment, so that "existing sign-in" means the existing sign-in.
- With `--api-key`, Codex gets an empty temporary `CODEX_HOME`, so a saved sign-in cannot answer in place of the key. The user's Codex configuration is not read in that run. This does not show whether a saved sign-in takes priority over a key, which is still open (see `codex-adapter.md`).
- The resume check closes the adapter and opens a new one, as after an app restart.
- A seeding method whose fact is not recalled counts as a failed check.
- A turn or resume with no result after three minutes fails, and so does a close after ten seconds, so the checks after it still run. Every approval request is denied.
- The shell script makes the temporary git repository, because host code outside the adapters may not start processes.
- An unknown option is reported without repeating it, because it could be a key pasted by mistake.
