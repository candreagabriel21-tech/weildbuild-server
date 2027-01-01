#!/usr/bin/env bash
# WeildBuild server CI. GitHub Actions runs exactly this script, and so can
# you on your own machine:   bash scripts/ci.sh
#
# Order: install, build, unit tests, then the two end-to-end suites. The
# smoke test and the bridge test each get their OWN fresh stack and database
# (scripts/stack.mjs): the bridge test kills the main server when it exits,
# and the smoke test's registrations trip the register rate limit the bridge
# test would hit.
set -euo pipefail
cd "$(dirname "$0")/.."

npm ci --no-audit --no-fund
npm run build
npm run test:all

# Never let the laptop bridge's self-updater rewrite the checkout under test.
export BRIDGE_UPDATE_CHECK=0

# Whatever happens below, no test stack is left running afterwards.
stop_stacks() {
  node scripts/stack.mjs down smoke
  node scripts/stack.mjs down bridge
}
trap stop_stacks EXIT

node scripts/stack.mjs up smoke
node smoke-test.mjs
node scripts/stack.mjs down smoke

node scripts/stack.mjs up bridge
node scripts/bridge-e2e-test.mjs
node scripts/stack.mjs down bridge

# The upgrade regression test: a stale Prisma client (the laptop after
# a files-only update) must not survive the bridge's boot. Reproduces
# the 2026-12-30 outage. See scripts/test-bridge-upgrade.mjs.
node scripts/test-bridge-upgrade.mjs

# Bridge 2.0 against hostile input: corrupt / conflicting / oversized jobs,
# garbage poll answers, an older bridge to take over from, dead and frozen
# Postgres, the stop flag. Throw-away database, no stack needed.
node scripts/bridge-chaos-test.mjs

# bridge-manifest.json must list every file with its current sha256, or
# the laptop updater would overwrite the new files with stale ones.
node scripts/build-bridge-manifest.mjs --check

echo "--- CI: all server checks passed ---"
