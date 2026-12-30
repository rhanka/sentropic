#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "FAIL: $*" >&2; exit 1; }
mkdir -p .tmp
scratch=$(mktemp -d .tmp/content-image.XXXXXX)
trap 'rm -rf "$scratch"' EXIT

content_hash() {
  local inputs input probe="$scratch/hash" before changed restored real api_source
  inputs=$(sed -n 's/^export API_VERSION[[:space:]]*?=.*echo "\([^"]*\)".*/\1/p' Makefile)
  grep -Fxq apps/artifact-content <<< "${inputs// /$'\n'}" || fail 'content sources are absent from API_VERSION'
  mkdir -p "$probe/apps"
  # Hash every canonical input; isolate any bytes edited below from the worktree.
  grep '^export API_VERSION ' Makefile > "$probe/Makefile"
  printf 'version:\n\t@echo $(API_VERSION)\n' >> "$probe/Makefile"
  for input in $inputs; do
    [ "$input" = apps/artifact-content ] && continue
    mkdir -p "$probe/$(dirname "$input")"
    cp -al "$PWD/$input" "$probe/$input"
  done
  cp -R apps/artifact-content "$probe/apps/"
  hash_version() { env -u API_VERSION make -s -C "$probe" version ENV="${ENV:?}"; }
  before=$(hash_version)
  real=$(env -u API_VERSION make -s -f "$probe/Makefile" version ENV="${ENV:?}")
  [ "$before" = "$real" ] || fail 'probe hash differs from the canonical API_VERSION'
  printf '\n// isolated content-only hash witness\n' >> "$probe/apps/artifact-content/src/index.ts"
  changed=$(hash_version)
  [ "$before" != "$changed" ] || fail 'content-only edit did not invalidate the canonical tag'
  cp apps/artifact-content/src/index.ts "$probe/apps/artifact-content/src/index.ts"
  restored=$(hash_version)
  [ "$before" = "$restored" ] || fail 'restoring content did not restore the canonical tag'
  api_source=api/src/index.ts
  # Break any hard link before editing, so the worktree bytes remain untouched.
  rm "$probe/$api_source"
  cp "$api_source" "$probe/$api_source"
  printf '\n// isolated API-only hash witness\n' >> "$probe/$api_source"
  [ "$before" != "$(hash_version)" ] || fail 'API-only edit did not invalidate the canonical tag'
  cp "$api_source" "$probe/$api_source"
  [ "$before" = "$(hash_version)" ] || fail 'restoring API source did not restore the canonical tag'
  mkdir -p "$probe/apps/artifact-content/dist"
  printf 'stale generated bundle' > "$probe/apps/artifact-content/dist/index.js"
  [ "$before" = "$(hash_version)" ] || fail 'generated content bundle perturbs the source hash'
  grep -Fxq 'apps/artifact-content/dist/' .dockerignore || fail 'generated content bundle enters the build context'
  echo "PASS: probe matches canonical API_VERSION ($real); content-only and API-only edits invalidate it; generated bundles do not"
}

content_filters() {
  # Lot 3 (BRCP0-EX2): the hand-written dorny filters were retired; replay the
  # COMPUTED affected set instead of parsing ci.yml filter blocks. A
  # content-only edit must select the api lane (apps/artifact-content is an
  # API area); a test-only edit must select a lane that runs CI. Any
  # computation error selects every lane (fail closed).
  node scripts/ci/ci-affected-set-guards.mjs --check-script-triggers --lanes api \
    --scripts apps/artifact-content/src/index.ts \
    || fail 'content-only edit does not trigger the API CI lane'
  node scripts/ci/ci-affected-set-guards.mjs --check-script-triggers \
    --scripts scripts/test-artifact-content-image.sh \
    || fail 'content-image test edits do not trigger CI'
  echo 'PASS: content-only and test-only changes trigger canonical image qualification'
}

content_build() {
  grep -Fxq 'COPY apps/artifact-content ./apps/artifact-content' api/Dockerfile || fail 'content sources are not copied for compilation'
  grep -Fq 'npx --no-install esbuild ../apps/artifact-content/src/index.ts' api/Dockerfile || fail 'real content entrypoint is not compiled'
  grep -Fq -- '--outfile=../apps/artifact-content/dist/index.js' api/Dockerfile || fail 'compiled content entrypoint has no runtime output'
  grep -Fxq 'COPY --from=build /workspace/apps/artifact-content/dist /workspace/apps/artifact-content/dist' api/Dockerfile || fail 'production stage does not retain content bundle'
  echo 'PASS: canonical Dockerfile compiles and retains the content entrypoint'
}

content_ci_identity() {
  local guard_job publish_job publish_head promotion
  # Read the whole job, stopping at the next job rather than at nested steps.
  guard_job=$(awk '/^  api-image-guards:$/ { found=1; next } found && /^  [a-z].*:$/ { exit } found { print }' .github/workflows/ci.yml)
  grep -Eq 'run: make test-artifact-content-image( [^[:space:]]+)* ENV=test-ci-api$' <<< "$guard_job" || fail 'CI does not qualify content on the transported canonical image'
  grep -Fq 'name: api-image' <<< "$guard_job" || fail 'content guard does not consume the transported image artifact'
  grep -Fq 'run: make load-api' <<< "$guard_job" || fail 'content guard does not verify the transported image receipt'
  publish_job=$(awk '/^  publish-api-image:$/ { found=1; next } found && /^  [a-z].*:$/ { exit } found { print }' .github/workflows/ci.yml)
  publish_head=$(awk '/^  publish-api-image:$/ { found=1; next } found && /^    needs:/ { print; exit }' .github/workflows/ci.yml)
  grep -Fq 'api-image-guards' <<< "$publish_head" || fail 'publisher does not require the image guards'
  grep -Fq "needs.api-image-guards.result == 'success'" <<< "$publish_job" || fail 'publisher does not gate on the image guards result'
  grep -Fq 'name: api-image' <<< "$publish_job" || fail 'publisher does not consume the tested image artifact'
  grep -Fq 'make load-api' <<< "$publish_job" || fail 'publisher does not verify the transported image receipt'
  ! grep -Eq 'make (build-api|build-api-image)' <<< "$publish_job" || fail 'publisher rebuilds the tested artifact'
  promotion=$(make --no-print-directory -n k8s-deploy-preprod API_VERSION=abc123 UI_VERSION=def456 \
    API_IMAGE_NAME=sentropic-api REGISTRY=registry.test.example ENV="${ENV:?}")
  grep -Fq 'kubectl apply -k deploy/k8s/overlays/preprod-a4' <<< "$promotion" || fail 'promotion bypasses the pinned preprod-a4 overlay'
  grep -Eq 'docker (build|push|tag)' <<< "$promotion" && fail 'promotion tags images ad hoc instead of the repinned overlay'
  grep -Fq 'node scripts/ci/preprod-repin.mjs' Makefile || fail 'promotion does not route canonical tags through preprod-repin'
  echo 'PASS: CI tests content on the transported image, publishes only after the guards, publishes the verified receipt without rebuilding and retains canonical promotion tags'
}

content_runtime() {
  make --no-print-directory verify-api-image ENV="${ENV:?}"
  # Run the recorded production artifact, with no source mounts, ports or service dependencies.
  API_IMAGE_REF=$(cat "${API_IMAGE_RECEIPT:-.tmp/ci-prod-image/api-image-id}") \
    docker compose -f docker-compose.yml -f docker-compose.test.yml -f docker-compose.ci.yml \
    run --rm --no-deps -T --entrypoint node api-sut --input-type=module - <<'NODE'
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const entry = '/workspace/apps/artifact-content/dist/index.js';
for (const directory of process.env.PATH.split(':').filter(Boolean)) {
  for (const command of ['npm', 'npx']) {
    assert.ok(!existsSync(join(directory, command)), `Unexpected runtime command: ${command}`);
  }
}
assert.ok(!existsSync('/workspace/node_modules/.bin/tsx'), 'Unexpected runtime tsx');
assert.ok(statSync(entry).isFile(), 'Missing compiled content entrypoint');
const env = { NODE_ENV: 'production', ARTIFACT_CONTENT_PORT: '8791' };
const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', bytes => { output += bytes; });
child.stderr.on('data', bytes => { output += bytes; });
const exit = once(child, 'exit');
try {
  let health;
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.equal(child.exitCode, null, `content entrypoint exited: ${output}`);
    try { health = await fetch('http://127.0.0.1:8791/healthz'); break; }
    catch { await delay(25); }
  }
  assert.equal(health?.status, 200, `content entrypoint did not listen: ${output}`);
  assert.equal(await health.text(), 'ok');
  assert.equal(health.headers.get('cache-control'), 'no-store');
  for (const path of ['/', '/_reader/activate', '/artifacts/private/blobs/sha256/secret']) {
    const response = await fetch(`http://127.0.0.1:8791${path}`, {
      headers: { 'x-forwarded-host': 'forged.content.example.test', 'x-subject-id': 'forged' },
    });
    assert.equal(response.status, 404);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
  }
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
  const [code, signal] = await exit;
  clearTimeout(timer);
  assert.equal(code, 0, output);
  assert.equal(signal, null);
} finally { if (child.exitCode === null) child.kill('SIGKILL'); }
const refused = spawnSync(process.execPath, [entry], {
  env: { ...env, APP_ARTIFACT_CONTENT_ENABLED: '1' }, encoding: 'utf8', timeout: 3000,
});
assert.equal(refused.status, 1);
assert.match(refused.stderr, /Artifact content startup refused/);
console.log('PASS: real pruned content entrypoint serves health, denies private reads, shuts down and refuses incomplete activation');
NODE
}

case "${1:-all}" in
  hash) content_hash ;;
  filters) content_filters ;;
  build) content_build ;;
  identity) content_ci_identity ;;
  static) content_hash; content_filters; content_build ;;
  runtime) content_runtime ;;
  all) content_hash; content_filters; content_build; content_ci_identity; content_runtime ;;
  *) fail 'Expected hash, filters, build, identity, static, runtime or all' ;;
esac
