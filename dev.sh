#!/bin/sh
set -eu
cd "$(dirname "$0")"
root=$(pwd -P)
node_version=$(cat .node-version)
pnpm_version=$(sed -n 's/.*"packageManager": "pnpm@\([0-9.]*\)".*/\1/p' package.json)
matches_pins() {
  [ "$(node --version 2>/dev/null || true)" = "v$node_version" ] &&
    [ "$(pnpm --version 2>/dev/null || true)" = "$pnpm_version" ]
}
if ! matches_pins; then
  PATH="$root/.local/toolchain/node-v$node_version/bin:$root/.local/toolchain/pnpm-$pnpm_version/node_modules/.bin:$PATH"
  export PATH
  if ! matches_pins; then
    sh scripts/bootstrap-macos.sh
    matches_pins || { echo "Could not locate the pinned Node and pnpm." >&2; exit 1; }
  fi
fi
pnpm install --frozen-lockfile
exec pnpm studio:dev
