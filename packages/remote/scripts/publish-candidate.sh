#!/bin/sh
# Called on merged main after the strict qualification of this local image.
set -eu
repository=ghcr.io/rhanka/sentropic-apps-remote
tag="$repository:$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
lock=$(dirname "$0")/../tests/interop-gate/h2a-client/package-lock.json
client=$(jq -ce '.packages["node_modules/@sentropic/h2a"] | {version, integrity} |
  select(.version and (.integrity | startswith("sha512-")))' "$lock")
config=$(docker image inspect "$1" --format '{{.Id}}')
printf '%s\n' "$config" | grep -Eq '^sha256:[a-f0-9]{64}$'
docker tag "$config" "$tag"
docker push "$tag"
digest=$(docker buildx imagetools inspect "$tag" | awk '$1 == "Digest:" { print $2; exit }')
printf '%s\n' "$digest" | grep -Eq '^sha256:[a-f0-9]{64}$'
image="$repository@$digest"
manifest=$(docker manifest inspect "$image")
printf '%s\n' "$manifest" | jq -e --arg config "$config" '.config.digest == $config' >/dev/null
jq -n --arg source "$GITHUB_SHA" --arg image "$image" --arg digest "$digest" \
  --arg config "$config" --argjson client "$client" \
  '{source: $source, image: $image, digest: $digest, config: $config, client: $client}' > remote-candidate.json
printf 'Remote candidate for %s\n\n%s\n' "$GITHUB_SHA" "$image" >> "$GITHUB_STEP_SUMMARY"
