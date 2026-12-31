#!/usr/bin/env bash
# WeildBuild server CI: everything GitHub Actions runs, in order. Stops at the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== typecheck"; npm run typecheck
echo "== unit tests"; npm test
echo "== end-to-end (real Postgres)"; npm run test:e2e
echo "== laptop bridge end-to-end"; npm run test:bridge
echo "== build"; npm run build
echo "all checks passed"
