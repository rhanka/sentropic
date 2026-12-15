#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .h2a/build
scratch=$(mktemp -d .h2a/build/tooling-test.XXXXXX)
probe=tools/ci-tooling-hash-probe.txt
test ! -e "$probe"
trap 'rm -rf "$scratch"; rm -f "$probe"' EXIT

# Exercise the real Make recipes without network pulls or image builds.
cat > "$scratch/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$DOCKER_CALL_LOG"
case "$1" in
  image) test "$CACHE_CASE" = hit ;;
  pull) echo 'Error response from daemon: manifest unknown' >&2; exit 1 ;;
  build|save) exit 0 ;;
  *) echo "Unexpected Docker command: $*" >&2; exit 1 ;;
esac
MOCK
chmod +x "$scratch/docker"

run_recipe() {
  PATH="$PWD/$scratch:$PATH" DOCKER_CALL_LOG="$PWD/$scratch/calls" CACHE_CASE="$1" \
    make --no-print-directory "${@:2}" API_TOOL_VERSION=tool-regression ENV="$ENV" \
    > "$scratch/output" 2>&1
}

registry() {
  run_recipe hit build-api-tool-image REGISTRY=
  grep -Fx 'image inspect sentropic-api-tools:tool-regression' "$scratch/calls"
  make -n save-api-tool REGISTRY= API_TOOL_VERSION=tool-regression ENV="$ENV" > "$scratch/save"
  grep -F 'ci-save-image IMAGE_KIND=api-tool IMAGE_REF=sentropic-api-tools:tool-regression' "$scratch/save"
  : > "$scratch/calls"
  run_recipe hit build-api-tool-image REGISTRY=registry.example/team
  grep -Fx 'image inspect registry.example/team/sentropic-api-tools:tool-regression' "$scratch/calls"
  echo 'PASS: empty registry and registry prefix produce valid toolbox references'
}

cache() {
  : > "$scratch/calls"
  run_recipe miss build-api-tool-image REGISTRY=registry.example/team
  grep -Fx 'pull registry.example/team/sentropic-api-tools:tool-regression' "$scratch/calls"
  grep -Fx 'build --target ci-tools -f api/Dockerfile -t registry.example/team/sentropic-api-tools:tool-regression .' "$scratch/calls"
  if grep -q 'manifest unknown' "$scratch/output"; then cat "$scratch/output"; return 1; fi
  echo 'PASS: cache miss builds successfully without a misleading pull error'
}

hash() {
  original=$(env -u API_TOOL_VERSION make -s api-tool-version ENV="$ENV")
  printf 'first\n' > "$probe"
  added=$(env -u API_TOOL_VERSION make -s api-tool-version ENV="$ENV")
  test "$original" != "$added"
  printf 'second\n' > "$probe"
  changed=$(env -u API_TOOL_VERSION make -s api-tool-version ENV="$ENV")
  test "$added" != "$changed"
  rm "$probe"
  restored=$(env -u API_TOOL_VERSION make -s api-tool-version ENV="$ENV")
  test "$original" = "$restored"
  echo 'PASS: tools input addition/edit invalidates hash; deletion restores it'
}

layers() {
  if grep '^FROM node:' api/Dockerfile e2e/Dockerfile | grep -Ev '@sha256:[a-f0-9]{64}'; then
    echo 'FAIL: Node base digest must be part of the image input key' >&2; return 1
  fi
  # Hardened-base contract (images-base lot): every api/Dockerfile stage is rooted
  # either on a local stage, on a stage selected by ARG, or on a base pinned by
  # digest. Digests are current.<image>.digest in the base-images rollout.json;
  # a repin is a deliberate edit of the Dockerfile AND this block.
  node_dev='ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51'
  node_runtime='ghcr.io/rhanka/base/node:26@sha256:f1c4092f4e76e2aabea0e664a63e2f87be4939e8ac9d68e40d420adda87ccaf0'
  # Report-only: the esbuild compiler stage keeps its own upstream toolchain image.
  golang_base='golang:1.26.10-alpine3.23@sha256:a07f231c19b03e6106cf442f02a5bcf262147e744d15b7b5e4b6d81d420c70a0'
  grep -E '^FROM ' api/Dockerfile | sed -E 's/^FROM +//; s/ +AS .*//' > "$scratch/froms"
  while read -r ref; do
    case "$ref" in
      '${BASE_FROM}'|'${TOOL_DEPS_IMAGE}'|base|dependencies|ci-tool-base|ci-tool-deps|development|build|production-dependencies) continue ;;
      "$node_dev"|"$node_runtime"|"$golang_base") continue ;;
      *) echo "FAIL: api/Dockerfile roots a stage on '$ref' — not a pinned hardened base, no alpine, no unpinned FROM" >&2; return 1 ;;
    esac
  done < "$scratch/froms"
  grep -Fxq "FROM $node_runtime AS production" api/Dockerfile || {
    echo 'FAIL: the shipped production stage is not rooted on the pinned base/node digest' >&2; return 1
  }
  for stage in deps-manifests dependencies ci-tool-deps idp-web-build; do
    grep -Fxq "FROM $node_dev AS $stage" api/Dockerfile || {
      echo "FAIL: build stage $stage is not rooted on the pinned base/node-dev digest" >&2; return 1
    }
  done
  make -n ci-build-api-target ci-build-api-tool ci-build-ui-target ci-build-e2e-target IMAGE_KIND=ui CI_IMAGE_CACHE=1 REGISTRY=registry.example/team ENV="$ENV" > "$scratch/builds"
  for kind in api-tool ui; do
    grep -F -- "--cache-from type=gha,scope=br78-v1-$kind-linux/amd64" "$scratch/builds"
    grep -F -- "--cache-to type=gha,scope=br78-v1-$kind-linux/amd64,mode=max" "$scratch/builds"
  done
  make -n ci-build-api-target IMAGE_KIND=api CI_IMAGE_CACHE=1 REGISTRY=registry.example/team ENV="$ENV" > "$scratch/builds-api"
  grep -F -- "--cache-from type=gha,scope=br78-v1-api-linux/amd64" "$scratch/builds-api"
  grep -F -- "--cache-to type=gha,scope=br78-v1-api-linux/amd64,mode=max" "$scratch/builds-api"
  make -n ci-build-e2e-target IMAGE_KIND=e2e CI_IMAGE_CACHE=1 REGISTRY=registry.example/team ENV="$ENV" > "$scratch/builds-e2e"
  grep -F -- "--cache-from type=gha,scope=br78-v1-e2e-linux/amd64" "$scratch/builds-e2e"
  grep -F -- "--cache-to type=gha,scope=br78-v1-e2e-linux/amd64,mode=max" "$scratch/builds-e2e"
  make -n ci-build-api ENV="$ENV" > "$scratch/api-resolver"
  grep -F -- 'node scripts/ci/resolve-api-image.mjs' "$scratch/api-resolver"
  make -n ci-build-ui ENV="$ENV" > "$scratch/ui-resolver"
  grep -F -- 'node scripts/ci/resolve-ui-image.mjs' "$scratch/ui-resolver"
  make -n ci-build-e2e ENV="$ENV" > "$scratch/e2e-resolver"
  grep -F -- 'node scripts/ci/resolve-e2e-image.mjs' "$scratch/e2e-resolver"
  make -n ci-build-api-target CI_IMAGE_CACHE=0 ENV="$ENV" > "$scratch/cold"
  grep -F -- '--no-cache --load' "$scratch/cold"
  if grep -Fq -- '--cache-from' "$scratch/cold"; then return 1; fi
  for cache_enabled in 0 1; do
    make -n ci-test-ui CI_IMAGE_CACHE="$cache_enabled" ENV="$ENV" > "$scratch/ui-tests"
    grep -F -- '--no-cache-filter=ui-tests' "$scratch/ui-tests"
    grep -F -- '--target ui-test-output' "$scratch/ui-tests"
    if [ "$cache_enabled" = 1 ]; then
      grep -F -- '--cache-from type=gha,scope=br78-v1-ui-linux/amd64' "$scratch/ui-tests"
    elif grep -Fq -- '--cache-from' "$scratch/ui-tests"; then return 1; fi
  done
  echo 'PASS: distinct persistent layer scopes and explicit cold-cache mode'
  echo 'PASS: UI tests execute afresh in both warm and cold image modes'
}

case "${1:-all}" in
  registry|cache|hash|layers) "$1" ;;
  all) registry; cache; hash; layers ;;
  *) echo 'Expected registry, cache, hash, layers or all' >&2; exit 1 ;;
esac
