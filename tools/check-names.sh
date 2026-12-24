#!/usr/bin/env bash
# Fails if a file or folder name contains a word banned by the Naming section of AGENTS.md.
# Usage: bash tools/check-names.sh [repository folder]
set -euo pipefail

command -v git >/dev/null 2>&1 || { echo "check-names: git is not installed" >&2; exit 1; }

repo="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
# "oauth" is also caught by "auth".
banned='auth|oauth|login|session|secret|credential|install|deploy'

# New files that are not ignored count too, so a bad name fails before it is committed.
paths="$(git -C "$repo" -c core.quotePath=false ls-files --cached --others --exclude-standard)"

if matches="$(grep -iE "$banned" <<<"$paths")"; then
  echo "check-names: these paths contain a banned word (see Naming in AGENTS.md):" >&2
  echo "$matches" >&2
  exit 1
fi
