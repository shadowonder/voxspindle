#!/bin/sh
# Optional local toolchain for macOS ARM64. The pinned versions can also come from a version manager.
set -eu
cd "$(dirname "$0")/.."
root=$(pwd -P)
node_version=$(cat .node-version)
case "$node_version" in *[!0-9.]*|'') echo "Invalid Node version pin" >&2; exit 1;; esac
pnpm_version=$(sed -n 's/.*"packageManager": "pnpm@\([0-9.]*\)".*/\1/p' package.json)
test -n "$pnpm_version"
if [ "$(node --version 2>/dev/null || true)" = "v$node_version" ] &&
   [ "$(pnpm --version 2>/dev/null || true)" = "$pnpm_version" ]; then
  echo "Pinned Node and pnpm are already on PATH."
  exit 0
fi
if [ "$(uname -s)/$(uname -m)" != "Darwin/arm64" ]; then
  echo "Use your version manager to install Node $node_version and pnpm $pnpm_version on this platform." >&2
  exit 1
fi
tools="$root/.local/toolchain"
mkdir -p "$tools"
temp=$(mktemp -d "$tools/download.XXXXXXXX")
trap 'rm -rf "$temp"' EXIT
trap 'exit 130' INT TERM
node_dir="$tools/node-v$node_version"
pnpm_dir="$tools/pnpm-$pnpm_version"
if [ ! -x "$node_dir/bin/node" ]; then
  archive="node-v$node_version-darwin-arm64.tar.gz"
  base="https://nodejs.org/dist/v$node_version"
  curl -fLsS --proto '=https' --retry 2 "$base/$archive" -o "$temp/$archive"
  curl -fLsS --proto '=https' --retry 2 "$base/SHASUMS256.txt" -o "$temp/SHASUMS256.txt"
  (cd "$temp"
    awk -v file="$archive" '$2 == file {print; found=1} END {exit !found}' SHASUMS256.txt > expected
    shasum -a 256 -c expected
    tar -xzf "$archive"
  )
  mv "$temp/${archive%.tar.gz}" "$node_dir"
fi
PATH="$node_dir/bin:$PATH"
export PATH
if [ ! -x "$pnpm_dir/node_modules/.bin/pnpm" ]; then
  npm install --prefix "$temp/pnpm" --ignore-scripts --no-audit --no-fund --cache "$tools/npm-cache" "pnpm@$pnpm_version"
  mv "$temp/pnpm" "$pnpm_dir"
fi
test "$(node --version)" = "v$node_version"
test "$("$pnpm_dir/node_modules/.bin/pnpm" --version)" = "$pnpm_version"
printf 'Activate the project-local toolchain in your shell:\nexport PATH="%s/bin:%s/node_modules/.bin:$PATH"\n' "$node_dir" "$pnpm_dir"
