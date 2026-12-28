#!/bin/sh
# Same sealed workspace and default test selection as cold-workspace.sh.
# Keep the one-worker limit and let Vitest partition its own discovery.
set -eu
case "$CM_ACTION" in
  unit-1|unit-2) shard="${CM_ACTION#unit-}/2" ;;
  *) exit 1 ;;
esac
cd /source
export CANDIDATE_NPM_VERSION="$(npm --version)"
export MANIFEST_GUARD_TOOL_DIR=/tmp/cm-tools
node scripts/ci/package-candidate.mjs verify-prepared "$CI_PACKAGE_CANDIDATES" cluster-mesh
tar -xzf "$CI_PACKAGE_CANDIDATES/prepared.tgz" -C /tmp
node scripts/ci/package-candidate.mjs verify "$CI_PACKAGE_CANDIDATES" cluster-mesh
cd /tmp/cm-workspace/packages/cluster-mesh
mkdir -p ../../.h2a
export NODE_PATH=/tmp/cm-tools/node_modules
exec /tmp/cm-tools/node_modules/.bin/vitest run tests --shard="$shard" \
  --exclude 'tests/engram-memory/mcp-memory-*.spec.ts' \
  --exclude tests/engram-memory/durable-memory.spec.ts --environment node --maxWorkers=1
