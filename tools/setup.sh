#!/usr/bin/env bash
# Downloads every dependency. This is the only script that needs the network.
set -euo pipefail
cd "$(dirname "$0")/.."

# rustup puts cargo here, which non-login shells often leave off PATH.
command -v cargo >/dev/null 2>&1 || PATH="$PATH:$HOME/.cargo/bin"

for tool in node npm cargo; do
  command -v "$tool" >/dev/null 2>&1 || { echo "setup: $tool is not installed" >&2; exit 1; }
done

npm ci
cargo fetch --locked --manifest-path src-tauri/Cargo.toml
