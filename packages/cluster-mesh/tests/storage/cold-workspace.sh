#!/bin/sh
# Run inside Docker. Copy sources, never host dependencies, into disposable storage.
set -eu
# Swarm registry contention (#827): mirror the host ~/.npmrc mitigation so
# cold installs do not stall on parallel sockets under swarm load.
export npm_config_maxsockets=3
workspace=/tmp/cm-workspace
export CANDIDATE_NPM_VERSION="$(npm --version)"
prepared=0
if [ -n "${CI_PACKAGE_CANDIDATES:-}" ] && { [ "$CM_ACTION" != candidate ] || [ -f "$CI_PACKAGE_CANDIDATES/candidates.json" ]; }; then
  cd /source
  MANIFEST_GUARD_TOOL_DIR=/tmp/cm-tools node scripts/ci/package-candidate.mjs verify-prepared "$CI_PACKAGE_CANDIDATES" cluster-mesh
  tar -xzf "$CI_PACKAGE_CANDIDATES/prepared.tgz" -C /tmp
  MANIFEST_GUARD_TOOL_DIR=/tmp/cm-tools node scripts/ci/package-candidate.mjs verify "$CI_PACKAGE_CANDIDATES" cluster-mesh
  if [ "$CM_ACTION" = candidate ]; then exit 0; fi
  prepared=1
else
mkdir -p "$workspace"
cd /source
tar --exclude=.git --exclude=node_modules --exclude=dist --exclude=tmp \
  --exclude='.env*' --exclude=.npmrc --exclude=.aws --exclude=.codex --exclude=.agents \
  --exclude=.tmp --exclude=.h2a --exclude=.remote -cf - . | tar -xf - -C "$workspace"
cd "$workspace"
test ! -d node_modules
mkdir /tmp/cm-tools
# Keep unrelated AI resolution on the repository's existing locked selection.
node --input-type=module -e 'import { readFileSync, writeFileSync } from "node:fs";
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  writeFileSync("/tmp/cm-tools/package.json", JSON.stringify({ private: true,
    overrides: { ai: lock.packages["node_modules/ai"].version } }));'
# The memory peer installs from the published registry pin (@sentropic/engram@0.38.0
# in CLUSTER_MESH_PEER_TOOLS); the committed tool lock carries its integrity.
# Shallow keeps transitive dependents nested so an installed @sentropic/*
# package can never shadow a workspace symlink below (a hoisted older
# llm-mesh required by a peer tool would otherwise break sibling builds).
npm_config_cache=/tmp/npm-cache node /source/scripts/ci/locked-tools.mjs --prefix /tmp/cm-tools --no-save \
  --ignore-scripts --no-audit --no-fund --install-strategy=shallow typescript@5.4.5 @types/node \
  vitest@4.1.5 pg@8.16.3 @stablelib/sha256@2.0.1 \
  @modelcontextprotocol/sdk@1.32.1 @aws-sdk/client-s3@3.1095.0 @aws-sdk/s3-request-presigner@3.1095.0 @types/pg@8.20.0 \
  esbuild@0.25.12 @simplewebauthn/browser@13.3.0 $CM_PEER_TOOLS >/dev/null
npm_config_cache=/tmp/npm-cache node /source/scripts/ci/locked-tools.mjs --prefix /tmp/cm-tools/.h2a-deps --no-save \
  --ignore-scripts --no-audit --no-fund \
  @hono/mcp@0.3.2 @hono/node-server@2.1.6 ajv@8.20.0 toml-eslint-parser@0.10.1 >/dev/null
rm -rf /tmp/cm-tools/.h2a-deps/node_modules/hono /tmp/cm-tools/.h2a-deps/node_modules/zod /tmp/cm-tools/.h2a-deps/node_modules/@modelcontextprotocol
ln -s /tmp/cm-tools/node_modules/hono /tmp/cm-tools/.h2a-deps/node_modules/hono
ln -s /tmp/cm-tools/node_modules/zod /tmp/cm-tools/.h2a-deps/node_modules/zod
ln -s /tmp/cm-tools/node_modules/@modelcontextprotocol /tmp/cm-tools/.h2a-deps/node_modules/@modelcontextprotocol
mkdir -p packages/cluster-mesh/node_modules/@hono
ln -s /tmp/cm-tools/.h2a-deps/node_modules/@hono/mcp packages/cluster-mesh/node_modules/@hono/mcp
ln -s /tmp/cm-tools/.h2a-deps/node_modules/@hono/node-server packages/cluster-mesh/node_modules/@hono/node-server
for dep in ajv toml-eslint-parser pkce-challenge eslint-visitor-keys fast-deep-equal fast-uri json-schema-traverse require-from-string; do
  ln -s "/tmp/cm-tools/.h2a-deps/node_modules/$dep" "packages/cluster-mesh/node_modules/$dep"
done
ln -s /tmp/cm-tools/node_modules node_modules
export NODE_PATH=/tmp/cm-tools/node_modules
mkdir -p node_modules/@sentropic
for package in packages/*; do
  [ -f "$package/package.json" ] || continue
  ln -s "$workspace/$package" "node_modules/@sentropic/${package##*/}"
done
tsc=/tmp/cm-tools/node_modules/.bin/tsc
if [ "$CM_ACTION" = candidate ]; then
  export MANIFEST_GUARD_TOOL_DIR=/tmp/cm-tools
  node scripts/ci/package-candidate.mjs produce "$CI_PACKAGE_CANDIDATES" cluster-mesh
  # The published engram memory dist imports @sentropic/mcp-broker/memory at module
  # scope, and prepared consumers resolve @sentropic/* through the workspace links.
  # The broker sits outside the cluster-mesh closure (mcp-platform comes with it),
  # so seal its dist for prepared lanes; fresh lanes build it in the loop below.
  "$tsc" --typeRoots /tmp/cm-tools/node_modules/@types -p packages/mcp-broker/tsconfig.json
  tar -czf "$CI_PACKAGE_CANDIDATES/prepared.tgz" -C /tmp cm-workspace cm-tools
  node scripts/ci/package-candidate.mjs seal "$CI_PACKAGE_CANDIDATES" cluster-mesh
  exit 0
fi
for package in contracts events chat-core llm-mesh oauth-verify mcp-auth auth-hono llm-gateway mcp-platform mcp-broker artifacts comments; do
  "$tsc" --typeRoots /tmp/cm-tools/node_modules/@types -p "packages/$package/tsconfig.json"
done
fi
cd "$workspace"
export NODE_PATH=/tmp/cm-tools/node_modules
export MANIFEST_GUARD_TOOL_DIR=/tmp/cm-tools
tsc=/tmp/cm-tools/node_modules/.bin/tsc
cd packages/cluster-mesh
mkdir -p ../../.h2a
if [ -f /source/.h2a/pg-crash-witness.json ]; then
  cp /source/.h2a/pg-crash-witness.json ../../.h2a/
fi
memory_mcp_launcher() {
  printf '%s\n' '{"extends":"./tsconfig.json","compilerOptions":{"rootDir":".","outDir":".memory-launcher","declaration":false,"declarationMap":false},"include":["src/**/*.ts","tests/engram-memory/mcp-launcher-host.ts"],"exclude":["dist","node_modules"]}' > tsconfig.memory-launcher.json
  "$tsc" -p tsconfig.memory-launcher.json || return
  ln -s ../assets .memory-launcher/assets || return
  ln -s .memory-launcher/src dist || return
  node tests/engram-memory/mcp-launcher-roundtrip.mjs
}
case "$CM_ACTION" in
  identity)
    sh tests/identity/run-profiles.sh ;;
  mesh-check|gateway-check)
    if [ "$CM_ACTION" = mesh-check ]; then cd ../llm-mesh; else cd ../llm-gateway; fi
    ln -s /tmp/cm-tools/node_modules node_modules
    "$tsc" --noEmit -p tsconfig.json
    if [ "$CM_ACTION" = gateway-check ]; then "$tsc" --noEmit -p tsconfig.test.json; fi
    /tmp/cm-tools/node_modules/.bin/vitest run tests --environment node --maxWorkers=1 ;;
  bash-release)
    bash_version=$(node -p 'require("./package.json").peerDependencies["@sentropic/bash"]')
    bash_archive=$(npm pack --ignore-scripts --registry=https://registry.npmjs.org --pack-destination /tmp "@sentropic/bash@$bash_version")
    node --input-type=module -e '
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      const digest = createHash("sha512").update(readFileSync(process.argv[1])).digest("base64");
      if (digest !== "5V4jMQx84jjn5GqYTp2my1Wy5dgNmk5VJjzHVzbrBfyE2JkqfeuR96Ab0m+v8ffuWOiw/ZcJMjSusSE7ksjlag==") {
        throw new Error("Published Bash archive differs from the verified release candidate");
      }' "/tmp/$bash_archive"
    mkdir -p node_modules/@sentropic/bash
    tar -xzf "/tmp/$bash_archive" --strip-components=1 -C node_modules/@sentropic/bash
    /tmp/cm-tools/node_modules/.bin/vitest run qualification/workstation/agent-terminal --environment node --maxWorkers=1 ;;
  memory-mcp-launcher)
    memory_mcp_launcher ;;
  memory-mcp-static)
    "$tsc" --noEmit -p tsconfig.json
    "$tsc" --noEmit -p tsconfig.test.json
    "$tsc" -p tsconfig.json
    node tests/engram-memory/package-contract.mjs
    node --check examples/memory-mcp-stdio.mjs
    /tmp/cm-tools/node_modules/.bin/vitest run tests --environment node --maxWorkers=1 \
      --exclude tests/engram-memory/durable-memory.spec.ts \
      --exclude 'tests/engram-memory/mcp-memory-*.spec.ts' ;;
  memory-mcp)
    # Keep diagnostics from independent static and behavioral checks in one receipt.
    status=0
    "$tsc" --noEmit -p tsconfig.json || status=1
    "$tsc" --noEmit -p tsconfig.test.json || status=1
    /tmp/cm-tools/node_modules/.bin/vitest run mcp-memory --environment node --maxWorkers=1 || status=1
    if [ "$status" = 0 ]; then memory_mcp_launcher || status=1; fi
    exit "$status" ;;
  platform-test)
    cd ../mcp-platform
    /tmp/cm-tools/node_modules/.bin/vitest run "${CM_SCOPE:-tests}" --environment node --maxWorkers=1 ;;
  stateful-consumer)
    if [ "$prepared" = 0 ]; then "$tsc" -p tsconfig.json; fi
    sh tests/packaging/stateful-consumer.sh ;;
  typecheck)
    "$tsc" --noEmit -p tsconfig.json
    "$tsc" --noEmit -p tsconfig.test.json ;;
  build)
    if [ "$prepared" = 0 ]; then "$tsc" -p tsconfig.json; fi
    node scripts/dist-scope.mjs
    node tests/engram-memory/package-contract.mjs
    rm -rf /source/packages/cluster-mesh/dist
    cp -R dist /source/packages/cluster-mesh/dist
    mkdir -p /source/packages/cluster-mesh/contracts
    cp contracts/engram-memory-neutral-contract-v1.d.ts /source/packages/cluster-mesh/contracts/ ;;
  test)
    if [ "${CM_SCOPE:-}" = tests/engram-memory/durable-memory.spec.ts ]; then
      "$tsc" -p tsconfig.json
      node tests/engram-memory/package-contract.mjs
      consumer=$(mktemp -d)
      npm pack --loglevel error --pack-destination "$consumer" >/dev/null
      if [ -n "${CI_PACKAGE_CANDIDATES:-}" ]; then
        (cd /source && node scripts/ci/package-candidate.mjs copy "$CI_PACKAGE_CANDIDATES" contracts "$consumer")
      else
        (cd ../contracts && npm pack --loglevel error --pack-destination "$consumer" >/dev/null)
      fi
      cp -R tests "$consumer/tests"
      cd "$consumer"
      # TEMPORARY (BRP5-EX2, GHSA-wp8c-jm64-5g84): remove once engram publishes on parse5 >= 8.1.1.
      printf '%s\n' '{"private":true,"type":"module","overrides":{"@sentropic/engram":{"parse5":"8.1.1"}}}' > package.json
      node /source/scripts/ci/locked-consumer.mjs --ignore-scripts --no-audit --no-fund ./sentropic-cluster-mesh-*.tgz ./sentropic-contracts-*.tgz \
        @sentropic/engram@0.38.0 vitest@4.1.5 pg@8.22.0 >/dev/null
      # Fixture relative paths target installed declarations/runtime/assets.
      # No checkout sources are copied into this consumer.
      ln -s node_modules/@sentropic/cluster-mesh/dist src
      ln -s node_modules/@sentropic/cluster-mesh/assets assets
      export MEMORY_INSTALLED_ROOT="$consumer"
      receipt=/source/tmp/memory-stage-b
      mkdir -p "$receipt"
      set +e
      ./node_modules/.bin/vitest run tests/engram-memory/durable-memory.spec.ts \
        --reporter=default --reporter=json --outputFile=stage-b-result.json --environment node --maxWorkers=1
      result=$?
      set -e
      cp stage-b-result.json package-lock.json ./sentropic-cluster-mesh-*.tgz "$receipt/"
      sha256sum ./sentropic-cluster-mesh-*.tgz > "$receipt/mesh.sha256"
      exit "$result"
    fi
    # The default unit lane excludes the required PostgreSQL MCP campaign.
    # Its dedicated CI make target provisions PostgreSQL and runs it without skips.
    set --
    if [ -z "$CM_PG_URL" ] && [ -z "${CM_SCOPE:-}" ]; then
      set -- --exclude 'tests/engram-memory/mcp-memory-*.spec.ts'
    fi
    case "${CM_SCOPE:-}" in
      tests/identity*)
        profile=sqlite
        if [ -n "$CM_PG_URL" ]; then profile=postgres; fi
        set -- --config "tests/identity/vitest.$profile.config.ts" ;;
    esac
    /tmp/cm-tools/node_modules/.bin/vitest run "${CM_SCOPE:-tests}" "$@" \
      --exclude tests/engram-memory/durable-memory.spec.ts --environment node --maxWorkers=1
    if [ -n "$CM_PG_URL" ] && [ "${CM_SCOPE:-}" = tests/storage/postgres- ] && [ -z "$CM_PG_CRASH_PHASE" ]; then
      sh tests/identity/run-profiles.sh
    fi
    if [ "$CM_PG_CRASH_PHASE" = seed ]; then
      mkdir -p /source/.h2a
      cp ../../.h2a/pg-crash-witness.json /source/.h2a/
    elif [ "$CM_PG_CRASH_PHASE" = verify ]; then
      rm /source/.h2a/pg-crash-witness.json
    fi ;;
  *) echo 'Unknown cluster-mesh action' >&2; exit 1 ;;
esac
