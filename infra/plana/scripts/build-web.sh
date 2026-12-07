#!/bin/sh
# Builds apps/web for StaticSite, which runs its command without a shell.
# $1, optional: the hosted app URL to bake into the bundle.
set -eu
if [ -n "${1:-}" ]; then export VITE_HOSTED_APP_URL="$1"; fi
vp run --filter @t3tools/web build
node scripts/apply-web-brand-assets.ts --channel latest
