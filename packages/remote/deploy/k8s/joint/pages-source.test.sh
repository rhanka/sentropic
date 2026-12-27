#!/usr/bin/env bash
set -eu
cd "${BASH_SOURCE[0]%/*}"
source ./pages-source.sh

root=$(git rev-parse --show-toplevel)
mkdir -p "$root/tmp"
apps=$(mktemp -d "$root/tmp/pages-source.XXXXXXXX")
trap 'rm -rf "$apps"' EXIT
git init -q --bare "$apps"
tree=$(git -C "$apps" mktree </dev/null)
parent=$(git -C "$apps" -c user.name=Fixture -c user.email=fixture@example.test commit-tree "$tree" -m Live)
head=$(git -C "$apps" -c user.name=Fixture -c user.email=fixture@example.test commit-tree "$tree" -p "$parent" -m Candidate)
plain=ghcr.io/rhanka/sentropic-apps-pages@sha256:$(printf 'a%.0s' {1..64})
joint=ghcr.io/rhanka/sentropic-apps-remote@sha256:$(printf 'b%.0s' {1..64})
candidate=sha256:$(printf 'c%.0s' {1..64})
live_image=$plain
scenario=ok

kubectl() {
  [[ $* == '-n test get deployment pages -o json' ]] || return 1
  jq -n --arg image "$live_image" --arg mode "$scenario" --arg joint "$joint" '{
    metadata: {generation: 2},
    status: {observedGeneration: (if $mode == "old-generation" then 1 else 2 end),
      replicas: 1, updatedReplicas: 1, availableReplicas: (if $mode == "unready" then 0 else 1 end)},
    spec: {replicas: 1, template: {spec: {containers: [{
      name: "pages", image: (if $mode == "wrong-image" then "wrong" else $image end),
      env: (if $image == $joint then [{name: "JOINT_FUNCTIONS", value: "pages"}] else [] end)
    }]}}}
  }'
  [[ $scenario != kubectl-error ]]
}

docker() {
  [[ $1/$2/$3 == buildx/imagetools/inspect && $5 == --format && $6 == '{{json .Image}}' ]] || return 1
  case $4 in
    "$plain")
      jq -c --arg revision "$parent" --arg mode "$scenario" '
        .image | if $mode == "unlisted" then . else .config.Labels["org.opencontainers.image.revision"] = $revision end' fixtures/pages-single.json ;;
    "$joint")
      jq -c --arg revision "$parent" '
        .image | map_values(.config.Cmd = ["/srv/joint/src/main.ts"]
          | .config.Labels["ca.sent-tech.pages.live-source"] = $revision)' fixtures/buildx-index.json ;;
    "ghcr.io/rhanka/sentropic-apps-remote@$candidate")
      jq -c --arg head "$head" --arg parent "$parent" --arg mode "$scenario" '
        .image | map_values(.config.Cmd = ["/srv/joint/src/main.ts"]
          | .config.Labels["ca.sent-tech.pages.live-source"] =
            (if $mode == "missing" then null elif $mode == "stale" then $parent
             elif $mode == "short" then $head[:10] else $head end))
        | if $mode == "mixed" then .["linux/arm64"].config.Labels["ca.sent-tech.pages.live-source"] = $parent else . end' fixtures/buildx-index.json
      [[ $scenario != registry-error ]] ;;
    *) return 1 ;;
  esac
}

expect_refusal() {
  local expected=$1 output
  shift
  if output=$(check_pages_source "$apps" test "$@" 2>&1) || [[ $output != *"$expected"* ]]; then
    printf 'Expected refusal for %s: %s\n' "$scenario" "$output" >&2
    exit 1
  fi
}

[[ $(check_pages_source "$apps" test "$plain" "${parent:0:10}" "$candidate") == \
  "Pages source verified: live $parent, candidate $head" ]]
live_image=$joint
[[ $(check_pages_source "$apps" test "$joint" label "$candidate") == \
  "Pages source verified: live $parent, candidate $head" ]]
expect_refusal 'must agree' "$joint" "$head" "$candidate"
for scenario in missing mixed short registry-error; do
  expect_refusal 'known full commit' "$joint" label "$candidate"
done
for scenario in old-generation unready kubectl-error; do
  expect_refusal 'available Pages Deployment' "$joint" label "$candidate"
done
scenario=wrong-image expect_refusal 'deployment' "$joint" label "$candidate"
scenario=ok expect_refusal 'available Pages Deployment' "$joint" label "sha256:$(printf '%064d' 0)"
live_image=$plain
scenario=unlisted expect_refusal 'no recorded Pages source' "$plain" label "$candidate"
# Use real Git to reject a candidate that is older than the live release.
old_parent=$parent
scenario=ok parent=$head head=$old_parent expect_refusal 'containing the live' "$plain" label "$candidate"
