#!/usr/bin/env bash
set -eu
source "${BASH_SOURCE[0]%/*}/pages-source.sh"

fixture_live=$(printf 'a%.0s' {1..40})
fixture_declared=$(printf 'b%.0s' {1..40})
fixture_digest=sha256:$(printf 'c%.0s' {1..64})
image=ghcr.io/rhanka/sentropic-apps-remote@sha256:$(printf 'd%.0s' {1..64})
scenario=ok
kubectl() {
  [[ $* == '-n test get deployment pages -o json' && $scenario != cluster-error ]] || return 1
  jq -n --arg image "${fixture_observed:-$image}" --arg joint "${fixture_joint:-no}" '{
    metadata: {generation: 1},
    status: {observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 1},
    spec: {replicas: 1, template: {spec: {containers: [{
      name: "pages", image: $image,
      env: (if $joint == "yes" then [{name: "JOINT_HEALTH_PORT", value: "9092"}] else [] end)
    }]}}}
  }'
}
docker() {
  [[ $1/$2/$3 == buildx/imagetools/inspect && $5 == --format && $6 == '{{json .Image}}' ]] || return 1
  case $4 in
    "$image") [[ $scenario != missing-live ]] && label_json "$fixture_live" ;;
    "ghcr.io/rhanka/sentropic-apps-remote@$fixture_digest")
      case $scenario in
        registry-error) label_json "$fixture_declared"; return 1 ;;
        missing) printf '{"config":{}}\n' ;;
        mixed) printf '{"linux/amd64":%s,"linux/arm64":%s}\n' "$(label_json "$fixture_live")" "$(label_json "$fixture_declared")" ;;
        short) label_json "${fixture_declared:0:10}" ;;
        *) label_json "$fixture_declared" ;;
      esac ;;
    *) return 1 ;;
  esac
}
label_json() {
  printf '{"config":{"Labels":{"ca.sent-tech.pages.live-source":"%s"}}}\n' "$1"
}
git() {
  [[ $1/$2 == -C/fake ]] || return 1
  case $3 in
    rev-parse)
      [[ $4 == --verify ]] || return 1
      case $5 in
        "$fixture_live^{commit}"|"${fixture_live:0:10}^{commit}") [[ $scenario != unknown-live ]] && printf '%s\n' "$fixture_live" ;;
        "$fixture_declared^{commit}") [[ $scenario != unknown-declared ]] && printf '%s\n' "$fixture_declared" ;;
        *) return 1 ;;
      esac ;;
    merge-base)
      [[ $4 == --is-ancestor && $5 == "$fixture_live" && $6 == "$fixture_declared" ]] || return 1
      case $scenario in stale) return 1 ;; git-error) return 128 ;; esac ;;
    *) return 1 ;;
  esac
}
check_pages_source fake test "$image" "${fixture_live:0:10}" "$fixture_digest"
check_pages_source fake test "$image" label "$fixture_digest"
for scenario in missing missing-live mixed short unknown-live unknown-declared stale git-error registry-error cluster-error; do
  if check_pages_source fake test "$image" label "$fixture_digest"; then
    printf 'Expected refusal: %s\n' "$scenario" >&2
    exit 1
  fi
done
scenario=ok
if fixture_observed=wrong check_pages_source fake test "$image" label "$fixture_digest" ||
  fixture_joint=yes check_pages_source fake test "$image" "${fixture_live:0:10}" "$fixture_digest" ||
  check_pages_source fake test "$image" label latest; then
  echo 'Expected refusal for mismatched live image, manual renewal revision or non-digest candidate' >&2
  exit 1
fi
