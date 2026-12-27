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

# Native modules build during install, and the desktop native-helper test
# compiles against libsecret when it changes.
if ! command -v cc >/dev/null || ! pkg-config --exists libsecret-1 2>/dev/null; then
  phase "native build tools"
  sudo -n apt-get update -qq
  sudo -n apt-get install -y -qq build-essential pkg-config libsecret-1-dev
fi

phase "install dependencies"
vp install --frozen-lockfile

# check:changed diffs against the merge base with the base branch: origin/main,
# or the branch in CRABBOX_GATE_BASE (e.g. origin/merge/upstream-2026-12-07) for
# work stacked on another branch, so only the caller's own changes are checked.
# Choose the comparison before fetching. On a raw sync this also defines HEAD.
positional=""
base="${CRABBOX_GATE_BASE:-main}"
if [ "$#" -gt 0 ] && [[ "$1" != -* ]]; then
  positional="$1"
  base="$positional"
  shift
fi
base="${base#refs/remotes/}"; base="${base#refs/heads/}"; base="${base#origin/}"
base_ref="refs/remotes/origin/$base"
# An unpushed HEAD arrives as files without .git; then put the base branch's tip
# under them, so every local change counts as uncommitted.
[ -d .git ] || git init -q
git remote get-url origin >/dev/null 2>&1 || git remote add origin https://github.com/Plana-Solutions/t3-plana.git
# Crabbox keeps run state under .crabbox/ in the workdir; branches without that
# ignore rule would count it as changed files and check everything.
mkdir -p .git/info && { grep -qx '.crabbox/' .git/info/exclude 2>/dev/null || echo '.crabbox/' >> .git/info/exclude; }
if ! git rev-parse -q --verify HEAD >/dev/null; then
  phase "fetch origin/$base tip"
  # With file contents: a blobless fetch makes the reset download them one at a time.
  git fetch --no-tags --depth=1 origin "refs/heads/$base:$base_ref"
  git reset -q "$base_ref"
  # The raw sync omits node_modules, editor links and empty submodule directories.
  # Restore only missing vendored fixtures from the synthetic index. Otherwise
  # their apparent deletions select Chromium, knip and the patch install check.
  git ls-files --deleted -z -- ':(glob).repos/**/node_modules/**' \
    ':(glob).repos/*/.vscode/tsrs-tsdk/**' .repos/alchemy-effect/submodules/{distilled,floci} |
    git checkout-index --stdin -z
  # Older git skips the index refresh on reset -q; without it every file looks modified.
  git update-index -q --refresh >/dev/null || true
elif [ -n "$positional" ] && git rev-parse -q --verify --end-of-options "$positional^{commit}" >/dev/null; then
  # A seeded checkout can also compare against an existing local ref or commit.
  base_ref="$positional"
elif ! git rev-parse -q --verify "$base_ref" >/dev/null; then
  phase "fetch origin/$base"
  git fetch --no-tags --filter=blob:none origin "refs/heads/$base:$base_ref"
fi

# Only skip setup for trees with no browser tests. Server preview tests launch
# Chromium directly, outside Vitest's browser project. Keep the old setup for
# unknown paths, Git failures, and explicit arguments that may change the plan.
needs_chromium() {
  local base_commit tracked untracked file
  [ "$#" -eq 0 ] || return 0
  base_commit=$(git merge-base HEAD "$base_ref") || return 0
  tracked=$(git diff --name-only --no-renames "$base_commit" --) || return 0
  untracked=$(git ls-files --others --exclude-standard) || return 0
  while IFS= read -r file; do
    case "$file" in
      apps/server/src/preview/*|*.browser.test.*) return 0 ;;
      ""|docs/*|*.md|.crabbox.yaml|scripts/crabbox-gate.sh) ;;
      infra/plana/*|infra/executor/*|infra/relay/*|.depot/workflows/*.yml|.grafts/plana/variants/fork.json) ;;
      apps/server/src/*|packages/*/src/*|apps/web/src/*.css|apps/web/src/*.json) ;;
      *) return 0 ;;
    esac
  done <<< "$tracked
$untracked"
  return 1
}

if [ -n "$positional" ] || needs_chromium "$@"; then
  phase "Playwright Chromium"
  node apps/web/node_modules/playwright/cli.js install --only-shell chromium
  browser=$(find "$HOME/.cache/ms-playwright" -name chrome-headless-shell -type f -print -quit)
  test -n "$browser"
  # Not grep -q: with pipefail, an early exit can SIGPIPE ldd and hide a match.
  if ldd "$browser" | grep '=> not found' >/dev/null; then
    sudo -n env "PATH=$PATH" node apps/web/node_modules/playwright/cli.js install-deps chromium
  fi
else
  phase "skip Chromium (no browser tests)"
fi

phase "check:changed against $base_ref ($(nproc) cores)"
CI=1 vp run check:changed "$base_ref" "$@"
phase "done"
