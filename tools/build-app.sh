#!/usr/bin/env bash
# Builds an unsigned Tandem.app with the UI and the agent host inside. Node and Codex are not
# included. Works offline once tools/setup.sh has run.
# Usage: bash tools/build-app.sh [--stage-only]
set -euo pipefail
cd "$(dirname "$0")/.."

fail() {
  echo "build-app: $1" >&2
  exit 1
}

stage_only=false
case "$*" in
  "") ;;
  --stage-only) stage_only=true ;;
  *) fail "usage: bash tools/build-app.sh [--stage-only]" ;;
esac

# rustup puts cargo here, which non-login shells often leave off PATH.
command -v cargo >/dev/null 2>&1 || PATH="$PATH:$HOME/.cargo/bin"

tools="node npm"
"$stage_only" || tools="$tools cargo rustc"
for tool in $tools; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"
done
bins="tsc vite"
"$stage_only" || bins="$bins tauri"
for bin in $bins; do
  [ -x "node_modules/.bin/$bin" ] || fail "$bin is missing, run: bash tools/setup.sh"
done
"$stage_only" || [ "$(uname -s)" = Darwin ] || fail "the app can only be built on macOS"

# The compiler keeps old output, which must not end up in the app.
rm -rf host/dist
npm run build --workspace host
npm run build --workspace ui

stage="build/stage"
rm -rf "$stage"
mkdir -p "$stage/host" "$stage/node_modules"
cp -Rp host/dist host/package.json "$stage/host/"

# npm says where each production dependency of the host is, whether it was hoisted to the root
# folder or not. The same layout is kept, so Node finds the same versions. Each line is
# path:name@version, with :EXTRANEOUS after it for a leftover package that nothing depends on.
packages="$(npm ls --offline --omit=dev --all --parseable --long --workspace host)" ||
  fail "the host's dependencies are incomplete, run: bash tools/setup.sh"
root="$(pwd -P)"
shopt -s dotglob nullglob
while IFS= read -r line; do
  relative="${line#"$root"/}"
  case "$relative" in
    *:EXTRANEOUS*) continue ;;
    node_modules/* | host/node_modules/*) relative="${relative%%:*}" ;;
    *) continue ;;
  esac
  # A link is a workspace of this repository, and the host is already staged.
  [ ! -L "$relative" ] || continue
  mkdir -p "$stage/$relative"
  # The whole package, with its permissions. Packages nested in it have their own lines, so its
  # node_modules folder is left out. -c clones the large SDK program where it can.
  for entry in "$relative"/*; do
    [ "$entry" != "$relative/node_modules" ] || continue
    cp -Rpc "$entry" "$stage/$relative/"
  done
done <<<"$packages"
shopt -u dotglob nullglob

node tools/check-staged-host.mjs "$stage"

if "$stage_only"; then
  echo "$root/$stage"
  exit 0
fi

app="src-tauri/target/release/bundle/macos/Tandem.app"
rm -rf "$app"
# The config file adds the staged folder to the app's resources.
# The CLI refuses CI=1, and true also keeps it from prompting.
CI=true CARGO_NET_OFFLINE=true node_modules/.bin/tauri build \
  --config src-tauri/tauri.bundle.conf.json --bundles app --no-sign -- --locked
[ -d "$app" ] || fail "the build did not produce $app"
echo "$app"
