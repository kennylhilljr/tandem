# Tandem

One Mac app that runs both Claude and Codex as coding agents: one chat list, one provider toggle that follows the open chat, and chats that can move between providers without losing history. "Tandem" is a working name.

Status: specification approved on 2026-12-24. Nothing is built yet.

- Parent PRD: [docs/prd/PRD-v1.md](docs/prd/PRD-v1.md)
- Component PRDs: [docs/prd/components](docs/prd/components)
- Build goals: [docs/goals](docs/goals)
- Rules for agents: [AGENTS.md](AGENTS.md)

Tandem drives each agent only through its vendor's published headless interface (the Claude Agent SDK and `codex app-server`). It does not modify, repackage, or script the vendor desktop apps.
