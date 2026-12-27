# Source from Bash. Buildx returns a config for a single runnable image, or
# configs keyed by platform. It excludes attestation manifests from .Image.
release_image_configs() (
  set -o pipefail
  docker buildx imagetools inspect "$1" --format '{{json .Image}}' |
    jq -ce 'if has("config") then [.] else [.[]] end
      | select(length > 0 and all(.[]; (.config | type) == "object"))'
)

release_digest() (
  local LC_ALL=C
  [[ $1 =~ ^sha256:[0-9a-f]{64}$ && $1 != sha256:$(printf '%064d' 0) ]]
)

release_image_kind() {
  jq -er 'map(if (.config.Cmd[-1] == "/srv/joint/src/main.ts") then "joint"
      elif (.config.Cmd[-1] == "src/main.ts") then "remote" else "unknown" end)
    | unique | select(length == 1) | .[0]' <<< "$1"
}

release_pages_label() {
  jq -er --arg mode "$2" '
    map(.config.Labels["ca.sent-tech.pages.live-source"] as $pages
      | if $mode == "live" and $pages == null then .config.Labels["org.opencontainers.image.revision"]
        else $pages end)
    | unique | select(length == 1)
    | .[0] | if . == null and $mode == "live" then "" else strings | select(length > 0) end' <<< "$1"
}

available_deployment_ref() (
  set -o pipefail
  kubectl -n "$1" get deployment "$2" -o json | jq -er --arg name "$2" '
    select(.metadata.generation != null and .status.observedGeneration == .metadata.generation
      and .spec.replicas == 1 and .status.replicas == 1
      and .status.updatedReplicas == 1 and .status.availableReplicas == 1)
    | .spec.template.spec.containers[] | select(.name == $name)
    | [.image, ([.env[]? | select(.name == "JOINT_FUNCTIONS")]
      | if length == 0 then "absent"
        elif length == 1 and .[0].value == $name then $name else "invalid" end)] | @tsv'
)

check_pages_source() (
  local LC_ALL=C
  local apps=$1 namespace=$2 live_image=$3 expected=$4 candidate=$5
  local repository=ghcr.io/rhanka/sentropic-apps-remote
  local observed configs live declared resolved resolved_expected
  if ! release_digest "$candidate" || ! release_digest "${live_image##*@}" ||
    [[ ${live_image%@*} != ghcr.io/rhanka/sentropic-apps-pages && ${live_image%@*} != "$repository" ]] ||
    ! observed=$(available_deployment_ref "$namespace" pages) ||
    ! configs=$(release_image_configs "$live_image"); then
    echo 'STOP: cannot verify the supplied digest on the available Pages Deployment' >&2
    return 1
  fi
  case $observed in
    "$live_image"$'\tabsent') [[ $live_image == ghcr.io/rhanka/sentropic-apps-pages@* ]] || return 1 ;;
    "$live_image"$'\tpages') [[ $live_image == "$repository@"* && $(release_image_kind "$configs") == joint ]] || return 1 ;;
    *) echo 'STOP: live Pages image or function differs from the expected deployment' >&2; return 1 ;;
  esac

  if ! live=$(release_pages_label "$configs" live); then
    echo 'STOP: live image configs disagree on the Pages source revision' >&2
    return 1
  fi
  if [[ -z $live ]]; then
    # sentropic-apps CI run 51414583920. This image has no revision label.
    case $live_image in
      ghcr.io/rhanka/sentropic-apps-pages@sha256:84b4849dc48eb9e5f1313dff7e3bff0bd9796708038c72bc6846deca64933d25)
        live=21fef8969cbcdeacf91f7067b9429454a10c695d ;;
      *) echo 'STOP: live image has no recorded Pages source revision' >&2; return 1 ;;
    esac
  fi
  if [[ ! $live =~ ^[0-9a-f]{40}$ ]] ||
    ! resolved=$(git -C "$apps" rev-parse --verify "$live^{commit}") || [[ $resolved != "$live" ]] ||
    { [[ $expected != label ]] &&
      { [[ ! $expected =~ ^[0-9a-f]{7,40}$ ]] ||
        ! resolved_expected=$(git -C "$apps" rev-parse --verify "$expected^{commit}") ||
        [[ $resolved_expected != "$live" ]]; }; }; then
    echo 'STOP: supplied Pages revision must agree with the verified live source' >&2
    return 1
  fi
  if ! configs=$(release_image_configs "$repository@$candidate") ||
    [[ $(release_image_kind "$configs") != joint ]] ||
    ! declared=$(release_pages_label "$configs" candidate) ||
    [[ ! $declared =~ ^[0-9a-f]{40}$ ]] ||
    ! resolved=$(git -C "$apps" rev-parse --verify "$declared^{commit}") ||
    [[ $resolved != "$declared" ]] ||
    ! git -C "$apps" merge-base --is-ancestor "$live" "$declared"; then
    echo 'STOP: candidate Pages source must be a known full commit containing the live Pages revision' >&2
    return 1
  fi
  printf 'Pages source verified: live %s, candidate %s\n' "$live" "$declared"
)
