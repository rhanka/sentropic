# Source from Bash. Arguments: sentropic-apps checkout, namespace, live image,
# live revision (or "label" for a joint renewal), candidate sha256 digest.
check_pages_source() (
  set -o pipefail
  local apps=$1 namespace=$2 live_image=$3 live=$4 candidate=$5
  local digest='sha256:[0-9a-f]{64}' commit='[0-9a-f]{40}'
  local repository=ghcr.io/rhanka/sentropic-apps-remote
  local observed declared resolved_live resolved_declared
  local label='
    if has("config") then [.] else [.[]] end
    | map(.config.Labels["ca.sent-tech.pages.live-source"])
    | unique | select(length == 1) | .[0] | strings'
  if [[ ! $candidate =~ ^$digest$ || $candidate = sha256:$(printf '%064d' 0) ||
        ! $live_image =~ ^ghcr\.io/rhanka/sentropic-apps-(pages|remote)@$digest$ ]] ||
    ! observed=$(kubectl -n "$namespace" get deployment pages -o json | jq -er --arg live "$live" '
      select(.status.observedGeneration == .metadata.generation
        and .spec.replicas == 1 and .status.replicas == 1
        and .status.updatedReplicas == 1 and .status.availableReplicas == 1)
      | .spec.template.spec.containers[] | select(.name == "pages")
      | select($live == "label" or all(.env[]?; .name != "JOINT_HEALTH_PORT" or .value != "9092"))
      | .image') ||
    [[ $observed != "$live_image" ]]; then
    echo 'STOP: expected the supplied image on the available Pages Deployment and label mode for a joint renewal' >&2
    return 1
  fi
  if [[ $live == label ]]; then
    if [[ $live_image != "$repository@"* ]] ||
      ! live=$(docker buildx imagetools inspect "$live_image" --format '{{json .Image}}' | jq -er "$label") ||
      [[ ! $live =~ ^$commit$ ]]; then
      echo 'STOP: live joint image is missing a valid, unanimous Pages source label' >&2
      return 1
    fi
  fi
  if ! declared=$(docker buildx imagetools inspect "$repository@$candidate" --format '{{json .Image}}' | jq -er "$label") ||
    [[ ! $declared =~ ^$commit$ || ! $live =~ ^[0-9a-f]{7,40}$ ]] ||
    ! resolved_live=$(git -C "$apps" rev-parse --verify "$live^{commit}") ||
    ! resolved_declared=$(git -C "$apps" rev-parse --verify "$declared^{commit}") ||
    [[ $resolved_declared != "$declared" ]] ||
    ! git -C "$apps" merge-base --is-ancestor "$resolved_live" "$declared"; then
    echo 'STOP: candidate Pages source must be a known full commit containing the live Pages revision' >&2
    return 1
  fi
  printf 'Pages source verified: live %s, candidate %s\n' "$resolved_live" "$declared"
)
