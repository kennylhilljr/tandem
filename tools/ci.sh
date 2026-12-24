#!/usr/bin/env bash
# Runs every check. Works offline once tools/setup.sh has run. Stops at the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() {
  echo "ci: $1" >&2
  exit 1
}

# rustup puts cargo here, which non-login shells often leave off PATH.
command -v cargo >/dev/null 2>&1 || PATH="$PATH:$HOME/.cargo/bin"

for tool in git node npm cargo rustc; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"
done

node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)' ||
  fail "Node 22.13 or later is required, found $(node -v)"

for bin in tsc vite vitest; do
  [ -x "node_modules/.bin/$bin" ] || fail "$bin is missing, run: bash tools/setup.sh"
done

# An x86_64 Rust toolchain on Apple silicon starts cc and ar as x86_64, which arm64-only Command
# Line Tools cannot run. In that case start both natively. The output stays x86_64.
if [ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] &&
  [[ "$(rustc -vV)" == *"host: x86_64-apple-darwin"* ]] &&
  ! arch -x86_64 xcrun --find clang >/dev/null 2>&1; then
  shims="$PWD/src-tauri/target/native-tools"
  mkdir -p "$shims"
  for tool in cc ar; do
    printf '#!/bin/sh\nexec arch -arm64 %s "$@"\n' "$tool" >"$shims/$tool"
    chmod +x "$shims/$tool"
  done
  export CARGO_TARGET_X86_64_APPLE_DARWIN_LINKER="$shims/cc"
  export CC_x86_64_apple_darwin="$shims/cc"
  export AR_x86_64_apple_darwin="$shims/ar"
  SDKROOT="$(xcrun --show-sdk-path)"
  export SDKROOT
fi

step() {
  echo "==> $*"
  "$@"
}

step bash tools/check-names.sh
step npm run typecheck --workspaces
step npm run test --workspaces
# The UI is built before cargo because Tauri needs ui/dist at compile time.
step npm run build --workspaces
step cargo test --offline --locked --manifest-path src-tauri/Cargo.toml
