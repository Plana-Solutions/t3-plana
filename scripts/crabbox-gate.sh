#!/usr/bin/env bash
# Runs `vp run check:changed` on a Crabbox builder (bare Ubuntu).
# Started by `crabbox job run gate` (see .crabbox.yaml); not meant for local use.
set -euo pipefail

started=$SECONDS
phase() { printf '\n==> %s (+%ss)\n' "$1" "$((SECONDS - started))"; }

vp_version=$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)
node_version=$(python3 -c 'import json; print(json.load(open("package.json"))["engines"]["node"])')

phase "Vite+ $vp_version, Node $node_version"
# Pin the monolithic layout CI uses, so vp lands in a known bin directory.
export VP_HOME="$HOME/.vite-plus"
export PATH="$VP_HOME/bin:$PATH"
if ! command -v vp >/dev/null || [ "$(vp --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" != "$vp_version" ]; then
  curl -fsSL https://vite.plus | VP_VERSION="$vp_version" bash
fi
VP_DOWNLOAD_TIMEOUT=120 vp env use "$node_version"

phase "install dependencies"
vp install --frozen-lockfile

phase "Playwright Chromium"
node apps/web/node_modules/playwright/cli.js install --only-shell chromium
browser=$(find "$HOME/.cache/ms-playwright" -name chrome-headless-shell -type f -print -quit)
if ldd "$browser" | grep -q '=> not found'; then
  sudo -n env "PATH=$PATH" node apps/web/node_modules/playwright/cli.js install-deps chromium
fi

# The desktop native-helper test compiles against libsecret when it changes.
if ! pkg-config --exists libsecret-1 2>/dev/null; then
  phase "libsecret build libraries"
  sudo -n apt-get update -qq
  sudo -n apt-get install -y -qq pkg-config libsecret-1-dev
fi

# check:changed diffs against the closest merge base with a remote main.
if ! git rev-parse -q --verify refs/remotes/origin/main >/dev/null; then
  phase "fetch origin/main"
  git remote get-url origin >/dev/null 2>&1 || git remote add origin https://github.com/Plana-Solutions/t3-plana.git
  git fetch --no-tags --filter=blob:none origin main:refs/remotes/origin/main
fi

phase "check:changed ($(nproc) cores)"
CI=1 vp run check:changed "$@"
phase "done"
