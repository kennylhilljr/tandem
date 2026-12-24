Build milestones M4 to M6 of Tandem on top of the finished M0 to M3. Read `AGENTS.md`, `docs/prd/PRD-v1.md`, component PRDs 05 to 08, and `docs/decisions.md` first. Keep the approved decisions and never edit an approved document in place.

1. M4, approvals and audit (PRD-05): the unified approval gate with the defaults in parent section 8, replacing the interim prompt; per-project overrides; the append-only audit log with a provider filter and export.
2. M5, handoff review and race mode (PRD-06, PRD-07).
3. M6, context, skills, dispatch (PRD-08): the shared MCP server list with ctxd first, repo skills for both providers, and the Unix socket dispatch endpoint, off by default.

Tests use the fake adapters and temporary folders only. Never write ctxd project or pool names anywhere in the repository.

Done means: `tools/ci.sh` passes and every requirement TDM-APR-001, TDM-AUD-001, TDM-REV-001, TDM-RACE-001, TDM-RACE-002, TDM-CTX-001, and TDM-DSP-001 has a passing test that cites it.
