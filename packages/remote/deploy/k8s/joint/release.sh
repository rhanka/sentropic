# Source from the sentropic checkout in Bash.
source "${BASH_SOURCE[0]%/*}/pages-source.sh"

joint_stop() { printf 'STOP: %s\n' "$*" >&2; return 1; }

setup_joint() {
  unset JOINT_READY
  JOINT_STATE=$1
  local phase=$2 activation
  case $phase in
    forward) activation=activation.env ;;
    rollback) activation=rollback-activation.env ;;
    *) joint_stop 'choose forward or rollback'; return 1 ;;
  esac
  [[ $JOINT_STATE == /* && -s $JOINT_STATE/move.sh && -s $JOINT_STATE/release.env &&
     -s $JOINT_STATE/$activation ]] || { joint_stop 'missing private release, MOVE or activation file'; return 1; }
  unset APPS NEW_NS SITE TIER WORK IMAGE_JOINT LIVE_PAGES_IMAGE LIVE_PAGES_REVISION
  unset -f start_pages check_home public_mode
  source "$JOINT_STATE/move.sh" && source "$JOINT_STATE/release.env" || return 1
  unset REMOTE_OWNER_USER_ID REMOTE_PINNED_NODE_ID REMOTE_V1_EXPIRES_AT
  source "$JOINT_STATE/$activation" || return 1
  [[ ${TIER:-} == preprod && ${NEW_NS:-} == sentropic-apps-remote-preprod &&
     -d ${APPS:-} && -n ${REMOTE_OWNER_USER_ID:-} && -n ${REMOTE_PINNED_NODE_ID:-} &&
     -n ${SITE:-} && -d ${WORK:-} ]] &&
    declare -F start_pages check_home public_mode >/dev/null ||
    { joint_stop 'missing preprod MOVE settings, helpers or activation values'; return 1; }
  if [[ $phase == forward ]] &&
    { ! release_digest "${IMAGE_JOINT:-}" || [[ -z ${LIVE_PAGES_IMAGE:-} || -z ${LIVE_PAGES_REVISION:-} ]]; }; then
    joint_stop 'missing candidate digest, live Pages image or live revision check'; return 1
  fi
  ROLLBACK_IMAGES="$HOME/remote-$TIER-before-joint.images"
  RELEASE=(API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-remote-joint)
  JOINT_READY=$phase
}

render_bundle() (
  set -o pipefail
  umask 077
  local output path
  output=$(REMOTE_DIGEST=$2 REMOTE_OWNER_USER_ID=$REMOTE_OWNER_USER_ID \
    REMOTE_PINNED_NODE_ID=$REMOTE_PINNED_NODE_ID REMOTE_V1_EXPIRES_AT=${REMOTE_V1_EXPIRES_AT:-} \
    make -f packages/remote/Makefile render-remote-preprod "TIER=$1" "${RELEASE[@]}" | tee /dev/stderr) || return 1
  path=$(sed -n 's/^Preprod bundle: \(.*\) (migration.yaml before rollout.yaml)$/\1/p' <<< "$output")
  [[ $path == /* && -s $path/migration.yaml && -s $path/rollout.yaml ]] ||
    { joint_stop 'make did not report a complete bundle'; return 1; }
  printf '%s\n' "$path" > "$JOINT_STATE/$3.bundle"
)

read_bundle() {
  local path
  IFS= read -r path < "$JOINT_STATE/$1.bundle" &&
    [[ $path == /* && -s $path/rollout.yaml && -s $path/migration.yaml ]] ||
    { joint_stop "missing saved $1 bundle"; return 1; }
  printf '%s\n' "$path"
}

render_objects() (
  set -o pipefail
  kubectl create --dry-run=client --validate=false -f "$1" -o json |
    jq -es '[.[] | if .kind == "List" then .items[] else . end]'
)

inspect_release() (
  set -o pipefail
  local desired
  desired=$(render_objects "$1") || return 1
  if ! jq -e --arg image "ghcr.io/rhanka/sentropic-apps-remote@$2" --arg ns "$NEW_NS" '
    [.[] | select(.kind == "Deployment") | .metadata as $meta
      | .spec.template.spec.containers[] | [$meta.namespace, $meta.name, .name, .image]]
    | sort == [[$ns,"pages","pages",$image],[$ns,"remote","remote",$image]]' <<< "$desired" >/dev/null; then
    joint_stop 'both rendered Deployments must pin the checked digest in the preprod namespace'
    return 1
  fi
  kubectl -n "$NEW_NS" get deployment remote pages -o json | jq -r --argjson desired "$desired" '
    def containers: .spec.template.spec | ((.initContainers // []) + .containers);
    .items as $live
    | if ([$live[].metadata.name] | sort) != ["pages","remote"] then error("missing live deployment") else $live[] end
    | .metadata.name as $name
    | [$desired[] | select(.kind == "Deployment" and .metadata.name == $name) | containers[]] as $planned
    | containers[] | .name as $container
    | ([$planned[] | select(.name == $container) | .env[]?.name]) as $names
    | [(.env[]? | {name, source: (.valueFrom // "literal")}),
       (.envFrom[]? | {source: .})][] as $entry
    | [$name, $container, ($entry.name // "envFrom"), ($entry.source | tojson),
       (if $entry.name and ($names | index($entry.name) | not) then "ABSENT FROM RENDER" else "" end)]
    | @tsv' |
    awk '{print} /\tABSENT FROM RENDER$/ {missing=1} END {exit missing}'
)

capture_previous_images() (
  umask 077
  set -o noclobber
  local remote image mode configs
  remote=$(available_deployment_ref "$NEW_NS" remote) || { joint_stop 'live Remote is not available'; return 1; }
  IFS=$'\t' read -r image mode <<< "$remote"
  [[ ${image%@*} == ghcr.io/rhanka/sentropic-apps-remote ]] &&
    release_digest "${image##*@}" && configs=$(release_image_configs "$image") || return 1
  case $mode in
    absent)
      [[ $(release_image_kind "$configs") == remote ]] || { joint_stop 'live Remote image is not plain'; return 1; }
      if [[ -e $ROLLBACK_IMAGES ]]; then
        cmp -s "$ROLLBACK_IMAGES" <(printf '%s\n' "$image" "$LIVE_PAGES_IMAGE") ||
          joint_stop 'saved first-roll images differ from the live pair'
      else
        printf '%s\n' "$image" "$LIVE_PAGES_IMAGE" > "$ROLLBACK_IMAGES"
      fi ;;
    remote)
      [[ $image == "$LIVE_PAGES_IMAGE" && $(release_image_kind "$configs") == joint ]] ||
        { joint_stop 'live joint Deployments must share a digest'; return 1; }
      if [[ -e $JOINT_STATE/previous-joint.image ]]; then
        cmp -s "$JOINT_STATE/previous-joint.image" <(printf '%s\n' "$image") ||
          joint_stop 'saved renewal image differs from live; use a new release directory'
      else
        printf '%s\n' "$image" > "$JOINT_STATE/previous-joint.image"
      fi ;;
    *) joint_stop 'unexpected JOINT_FUNCTIONS on Remote' ;;
  esac
)

pages_source_gate() {
  check_pages_source "$APPS" "$NEW_NS" "$LIVE_PAGES_IMAGE" "$LIVE_PAGES_REVISION" "$IMAGE_JOINT"
}

prepare_joint_release() {
  local bundle
  [[ ${JOINT_READY:-} == forward ]] || { joint_stop 'run setup_joint successfully for forward first'; return 1; }
  pages_source_gate && capture_previous_images &&
    render_bundle joint-preprod "$IMAGE_JOINT" forward &&
    bundle=$(read_bundle forward) &&
    inspect_release "$bundle/rollout.yaml" "$IMAGE_JOINT" &&
    kubectl apply --dry-run=server -f "$bundle/rollout.yaml" -o yaml
}

apply_joint_rollout() (
  set -o pipefail
  local objects pod
  local ingress='(.kind == "NetworkPolicy" and .metadata.name == "pages-traefik-ingress")'
  objects=$(render_objects "$1") &&
    jq -e "{apiVersion:\"v1\", kind:\"List\", items: map(select($ingress | not))}" <<< "$objects" |
      kubectl apply -f - &&
    kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s &&
    pod=$(kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages -o json |
      jq -er --arg image "ghcr.io/rhanka/sentropic-apps-remote@$2" '
        .items | select(length == 1) | .[0]
        | select(.metadata.deletionTimestamp == null
          and any(.status.conditions[]?; .type == "Ready" and .status == "True")
          and any(.spec.containers[]; .name == "pages" and .image == $image))
        | "pod/" + .metadata.name') &&
    check_function pages 9092 "$pod" | jq -e '
      .functions | keys == ["pages"] and .pages.state == "serving"' &&
    jq -e ".[] | select($ingress)" <<< "$objects" | kubectl apply -f - ||
    joint_stop 'workload or ingress apply failed; check the Pages rollout and use the saved rollback if needed'
)

apply_joint_release() {
  local bundle
  [[ ${JOINT_READY:-} == forward ]] || { joint_stop 'run setup_joint successfully for forward first'; return 1; }
  bundle=$(read_bundle forward) &&
    pages_source_gate && inspect_release "$bundle/rollout.yaml" "$IMAGE_JOINT" &&
    capture_previous_images &&
    kubectl -n "$NEW_NS" delete job remote-migration --ignore-not-found --wait=true &&
    kubectl apply --dry-run=server -f "$bundle/migration.yaml" &&
    kubectl apply -f "$bundle/migration.yaml" &&
    kubectl -n "$NEW_NS" wait --for=condition=complete job/remote-migration --timeout=600s &&
    pages_source_gate && apply_joint_rollout "$bundle/rollout.yaml" "$IMAGE_JOINT"
}

remote_public() {
  curl -sS --max-time 10 -H 'Accept: text/html' -o /dev/null \
    -w '%{http_code} %{redirect_url}\n' https://preprod.remote.sent-tech.ca/
}

check_function() {
  kubectl -n "$NEW_NS" exec "${3:-deployment/$1}" -c "$1" -- node -e \
    'fetch("http://127.0.0.1:" + process.argv[1] + "/functions").then(async r => {
      if (!r.ok) process.exitCode = 1;
      console.log(await r.text());
    }).catch(() => { process.exitCode = 1; })' "$2"
}

check_joint_release() {
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s &&
    kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s &&
    check_function remote 9091 && check_function pages 9092 &&
    check_home "$NEW_NS" pages on remote && remote_public && public_mode
}

restore_joint_release() {
  local image configs bundle
  [[ ${JOINT_READY:-} == rollback ]] || { joint_stop 'run setup_joint successfully for rollback first'; return 1; }
  IFS= read -r image < "$JOINT_STATE/previous-joint.image" &&
    [[ ${image%@*} == ghcr.io/rhanka/sentropic-apps-remote ]] &&
    release_digest "${image##*@}" && configs=$(release_image_configs "$image") &&
    [[ $(release_image_kind "$configs") == joint ]] || { joint_stop 'missing or invalid previous joint image'; return 1; }
  local digest=${image##*@}
  render_bundle joint-preprod "$digest" rollback-joint &&
    bundle=$(read_bundle rollback-joint) &&
    inspect_release "$bundle/rollout.yaml" "$digest" &&
    kubectl apply --dry-run=server -f "$bundle/rollout.yaml" -o yaml &&
    apply_joint_rollout "$bundle/rollout.yaml" "$digest"
}

restore_previous_pages() (
  local before pages overlay
  [[ ${JOINT_READY:-} == rollback ]] || { joint_stop 'run setup_joint successfully for rollback first'; return 1; }
  { IFS= read -r before && IFS= read -r pages; } < "$ROLLBACK_IMAGES" &&
    release_digest "${pages##*@}" || { joint_stop 'missing or invalid first-roll Pages image'; return 1; }
  case ${pages%@*} in
    ghcr.io/rhanka/sentropic-apps-pages) overlay="remote-$TIER" ;;
    ghcr.io/rhanka/sentropic-apps-remote) overlay="remote-$TIER-joint" ;;
    *) joint_stop 'unexpected Pages image repository'; return 1 ;;
  esac
  start_pages "$overlay" on "${pages##*@}" &&
    check_home "$NEW_NS" pages on remote && public_mode
)

restore_plain_remote() {
  local before configs bundle
  [[ ${JOINT_READY:-} == rollback ]] || { joint_stop 'run setup_joint successfully for rollback first'; return 1; }
  IFS= read -r before < "$ROLLBACK_IMAGES" &&
    [[ ${before%@*} == ghcr.io/rhanka/sentropic-apps-remote ]] &&
    release_digest "${before##*@}" && configs=$(release_image_configs "$before") &&
    [[ $(release_image_kind "$configs") == remote ]] || { joint_stop 'saved Remote image must be plain'; return 1; }
  render_bundle preprod "${before##*@}" rollback-remote &&
    bundle=$(read_bundle rollback-remote) &&
    kubectl apply --dry-run=server -f "$bundle/rollout.yaml" -o yaml &&
    kubectl apply -f "$bundle/rollout.yaml" &&
    kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s && remote_public
}

retire_joint_postgres_policy() (
  set -o pipefail
  local bundle policy
  [[ ${JOINT_READY:-} == rollback ]] || { joint_stop 'run setup_joint successfully for rollback first'; return 1; }
  bundle=$(read_bundle forward) &&
    policy=$(render_objects "$bundle/rollout.yaml" |
      jq -ce '.[] | select(.kind == "NetworkPolicy" and .metadata.name == "joint-pages-to-postgres")') ||
    return 1
  kubectl -n "$NEW_NS" get networkpolicy/postgres-ingress statefulset/remote-postgres deployment/pages -o json |
    jq -e '
      def matches($labels):
        (.matchExpressions // [] | length == 0)
        and all((.matchLabels // {} | to_entries[]); $labels[.key] == .value);
      (.items[] | select(.kind == "StatefulSet") | .spec.template.metadata.labels) as $postgres
      | (.items[] | select(.kind == "Deployment") | .spec.template.metadata.labels) as $pages
      | .items[] | select(.kind == "NetworkPolicy") | .spec
      | (.podSelector | matches($postgres)) and (.policyTypes | index("Ingress") != null)
        and any(.ingress[]?;
          any(.ports[]?; (.protocol // "TCP") == "TCP" and .port == 5432)
          and any(.from[]?; has("podSelector") and (has("namespaceSelector") | not)
            and .podSelector.matchLabels["app.kubernetes.io/name"] == "pages"
            and (.podSelector | matches($pages))))' ||
    { joint_stop 'platform PostgreSQL allowance unproven; keep the joint policy'; return 1; }
  kubectl -n "$NEW_NS" delete networkpolicy joint-pages-to-postgres --ignore-not-found &&
    check_home "$NEW_NS" pages on remote && public_mode && return 0
  kubectl apply -f - <<< "$policy" || joint_stop 'could not restore the saved PostgreSQL policy'
  joint_stop 'policy removal or post-removal checks failed'
)
