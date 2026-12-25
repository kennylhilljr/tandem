#!/usr/bin/env bash
# Owner-run check against the real Claude and Codex. Tests and CI never run it.
# Usage: bash tools/smoke.sh [--yes] [--api-key]
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage: bash tools/smoke.sh [--yes] [--api-key]

Builds the agent host, then checks the real Claude and Codex in a temporary git
repository: one prompt, a resume of the same conversation, and for Codex both
ways of seeding context.

Real usage may cost money, on your subscription or on your API keys.

  --yes      Do not ask for confirmation before contacting a provider.
  --api-key  Use ANTHROPIC_API_KEY and OPENAI_API_KEY from the environment.
             Without it the existing sign-in is used.
  --help     Show this text. Builds nothing and starts no provider.

Run bash tools/setup.sh first. Exits non-zero if any check failed.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --help | -h)
      usage
      exit 0
      ;;
  esac
done

for arg in "$@"; do
  case "$arg" in
    --yes | --api-key) ;;
    *)
      # The option is not shown, because it could be a key pasted by mistake.
      echo "smoke: unknown option" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for tool in git node npm; do
  command -v "$tool" >/dev/null 2>&1 || { echo "smoke: $tool is not installed" >&2; exit 1; }
done

npm run build --workspace host

work="$(mktemp -d "${TMPDIR:-/tmp}/tandem-smoke.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir "$work/repo" "$work/codex-home"
git init --quiet "$work/repo"

TANDEM_SMOKE_REPO="$work/repo" TANDEM_SMOKE_CODEX_HOME="$work/codex-home" \
  node host/dist/adapters/smoke.js "$@"
