#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export FIXTURES=$PWD/packages/remote/deploy/k8s/joint/fixtures
export ROOT=$PWD
mkdir -p tmp
sandbox=$(mktemp -d "$PWD/tmp/joint-readme.XXXXXXXX")
trap 'rm -rf "$sandbox"' EXIT
export HOME=$sandbox JOINT_RELEASE_DIR=$sandbox/release LOG=$sandbox/calls
export NS=sentropic-apps-remote-preprod REPO=ghcr.io/rhanka/sentropic-apps-remote
export PLAIN=$REPO@sha256:$(printf 'a%.0s' {1..64})
export PAGES=ghcr.io/rhanka/sentropic-apps-pages@sha256:$(printf 'b%.0s' {1..64})
export PRIOR=$REPO@sha256:$(printf 'c%.0s' {1..64})
export NEXT=$REPO@sha256:$(printf 'd%.0s' {1..64})
export REVISION=$(git rev-parse HEAD)
mkdir "$JOINT_RELEASE_DIR"
cat > "$JOINT_RELEASE_DIR/move.sh" <<'MOVE'
TIER=preprod NEW_NS=$NS APPS=$ROOT WORK=$JOINT_RELEASE_DIR SITE=preprod.pages.sent-tech.ca
check_home() { kubectl -n "$1" exec deployment/pages -c pages -- check-home; }
public_mode() { curl "https://$SITE/upload/publish"; }
start_pages() {
  [[ $1 == remote-preprod && $2 == on && $3 == "${PAGES##*@}" ]] &&
    kubectl delete deployment/pages && kubectl wait --for=delete pod/old &&
    kubectl apply -f standalone-pages.yaml
}
MOVE
printf 'REMOTE_OWNER_USER_ID=owner\nREMOTE_PINNED_NODE_ID=node\n' > "$JOINT_RELEASE_DIR/activation.env"
cp "$JOINT_RELEASE_DIR/activation.env" "$JOINT_RELEASE_DIR/rollback-activation.env"

record() { printf '%s\n' "$*" >> "$LOG"; }
deployment() {
  jq -n --arg name "$1" --arg image "$2" --arg mode "$3" --arg ns "$NS" '
    {kind:"Deployment", metadata:{name:$name,namespace:$ns,generation:1},
     status:{observedGeneration:1,replicas:1,updatedReplicas:1,availableReplicas:1},
     spec:{replicas:1,template:{metadata:{labels:{"app.kubernetes.io/name":$name}},spec:{containers:[
       {name:$name,image:$image,env:(if $mode == "" then [] else [{name:"JOINT_FUNCTIONS",value:$mode}] end)}
     ]}}}}'
}
make() {
  record "render $4 $REMOTE_DIGEST"
  local bundle
  bundle=$(mktemp -d "$JOINT_RELEASE_DIR/render.XXXXXXXX")
  printf '%s\n' "$REMOTE_DIGEST" > "$bundle/rollout.yaml"
  printf 'migration\n' > "$bundle/migration.yaml"
  printf 'Preprod bundle: %s (migration.yaml before rollout.yaml)\n' "$bundle"
}
docker() {
  [[ $1/$2/$3 == buildx/imagetools/inspect ]] || return 1
  record "inspect $4"
  local cmd=/srv/joint/src/main.ts
  case $4 in "$PAGES") cmd=/pages ;; "$PLAIN") cmd=src/main.ts ;; esac
  jq -c --arg cmd "$cmd" --arg revision "$REVISION" '.image
    | .config.Cmd = [$cmd] | .config.Labels["ca.sent-tech.pages.live-source"] = $revision' "$FIXTURES/pages-single.json"
}
curl() { record "public ${*: -1}"; }
kubectl() {
  case "$*" in
    "-n $NS get deployment pages -o json") record 'source'; deployment pages "$LIVE" "$PAGES_MODE" ;;
    "-n $NS get deployment remote -o json") deployment remote "$REMOTE_LIVE" "$REMOTE_MODE" ;;
    "-n $NS get deployment remote pages -o json")
      record 'env'
      { deployment remote "$REMOTE_LIVE" "$REMOTE_MODE"; deployment pages "$LIVE" "$PAGES_MODE"; } | jq -s '{items:.}' ;;
    'create --dry-run=client --validate=false -f '*)
      local digest
      IFS= read -r digest < "$5"
      deployment remote "$REPO@$digest" remote
      deployment pages "$REPO@$digest" pages
      printf '%s\n' '{"kind":"NetworkPolicy","metadata":{"name":"pages-traefik-ingress"}}' \
        '{"kind":"NetworkPolicy","metadata":{"name":"joint-pages-to-postgres"}}' ;;
    'apply --dry-run=server -f '*)
      record "preview ${4##*/}"
      if [[ $4 == */rollout.yaml ]]; then [[ $* == *'-o yaml' ]] || return 1; fi ;;
    'apply -f -')
      jq -er 'if .kind == "List" then
          if any(.items[]; .metadata.name == "pages-traefik-ingress") then error("early ingress") else "workloads" end
        else .metadata.name end' | while IFS= read -r item; do record "$item"; done ;;
    'apply -f '* ) record "apply ${3##*/}" ;;
    "-n $NS rollout status deployment/pages"*) record 'pages rollout' ;;
    "-n $NS get pod -l app.kubernetes.io/name=pages -o json")
      record 'pages pods'
      jq -n --arg image "$TARGET" --arg old "${OLD_POD:-}" '{items:[
        {metadata:{name:"ready"},spec:{containers:[{name:"pages",image:$image}]},
         status:{conditions:[{type:"Ready",status:"True"}]}}
        ] + (if $old == "yes" then [{metadata:{name:"old",deletionTimestamp:"now"}}] else [] end)}' ;;
    "-n $NS exec pod/ready -c pages"*)
      record 'pages serving'
      printf '{"functions":{"pages":{"state":"%s"}}}\n' "${PAGES_STATE:-serving}" ;;
    "-n $NS get networkpolicy/postgres-ingress "*)
      printf '%s\n' '{"items":[
        {"kind":"StatefulSet","spec":{"template":{"metadata":{"labels":{"tier":"db"}}}}},
        {"kind":"Deployment","spec":{"template":{"metadata":{"labels":{"app.kubernetes.io/name":"pages"}}}}},
        {"kind":"NetworkPolicy","spec":{"podSelector":{"matchLabels":{"tier":"db"}},"policyTypes":["Ingress"],
         "ingress":[{"ports":[{"port":5432}],"from":[{"podSelector":{"matchLabels":{"app.kubernetes.io/name":"pages"}}}]}]}}]}' ;;
    "-n $NS exec deployment/pages -c pages -- check-home")
      record 'home'; [[ ${FAIL_HOME:-} != yes ]] ;;
    'delete deployment/pages'|'wait --for=delete pod/old') record "$*" ;;
    "-n $NS "*) record "${*:3}" ;;
    *) printf 'Unexpected kubectl %s\n' "$*" >&2; return 1 ;;
  esac
}
export -f record deployment make docker curl kubectl

# Save the literal fences by runbook section and run recovery in a new Bash.
awk -v dir="$sandbox" '
  BEGIN { phase="forward" }
  /^## Way back/ { phase="recovery" }
  /^### Previous joint/ { phase="joint" }
  /^### Standalone/ { phase="plain" }
  /^```bash$/ { block=1; next }
  /^```$/ { block=0 }
  block { print >> (dir "/" phase ".bash") }
' packages/remote/deploy/k8s/joint/README.md
cat "$sandbox/recovery.bash" "$sandbox/plain.bash" > "$sandbox/standalone.bash"
cat "$sandbox/recovery.bash" "$sandbox/joint.bash" > "$sandbox/renewal.bash"

# Paste each setup fence into Bash with errexit off, as in an operator shell.
awk '/^prepare_joint_release$/{exit} {print}' "$sandbox/forward.bash" > "$sandbox/preflight.bash"
JOINT_RELEASE_DIR="$sandbox/missing" NEW_NS="$NS" bash -s "$sandbox" <<'BASH'
for block in preflight recovery; do
  if source "$1/$block.bash" 2> "$1/stop"; then exit 1; fi
  [[ $(<"$1/stop") == 'STOP: missing private release, MOVE or activation file' ]] || exit 1
done
for step in prepare_joint_release apply_joint_release restore_joint_release restore_previous_pages \
  restore_plain_remote retire_joint_postgres_policy; do
  "$step" > "$1/stop" 2>&1
  [[ $? == 1 ]] || exit 1
  output=$(<"$1/stop")
  [[ $output == 'STOP: run setup_joint '* && $output != *$'\n'* ]] || exit 1
done
[[ ! -s $LOG ]]
BASH

# Compare the ordered calls that control the release and ingress.
assert_calls() {
  awk '/^(source|inspect |env|render |preview |apply |delete |wait |workloads$|pages rollout$|pages pods$|pages serving$|pages-traefik-ingress$|joint-pages-to-postgres$|home$|public )/' "$LOG" |
    diff -u - <(printf '%s\n' "$@")
  : > "$LOG"
}
remote_public_call='public https://preprod.remote.sent-tech.ca/'
pages_public_call='public https://preprod.pages.sent-tech.ca/upload/publish'
forward() {
  local source_calls=(source "inspect $LIVE" "inspect $NEXT")
  printf 'IMAGE_JOINT=%s\nLIVE_PAGES_IMAGE=%s\nLIVE_PAGES_REVISION=label\n' "${NEXT##*@}" "$LIVE" > "$JOINT_RELEASE_DIR/release.env"
  bash -eo pipefail "$sandbox/forward.bash"
  assert_calls "${source_calls[@]}" "inspect $REMOTE_LIVE" "render TIER=joint-preprod ${NEXT##*@}" env 'preview rollout.yaml' \
    "${source_calls[@]}" env "inspect $REMOTE_LIVE" 'delete job remote-migration --ignore-not-found --wait=true' 'preview migration.yaml' \
    'apply migration.yaml' 'wait --for=condition=complete job/remote-migration --timeout=600s' \
    "${source_calls[@]}" workloads 'pages rollout' 'pages pods' 'pages serving' pages-traefik-ingress \
    'pages rollout' home "$remote_public_call" "$pages_public_call" \
    'wait --for=delete pod -l app.kubernetes.io/name=pages --timeout=180s' "$pages_public_call" "$remote_public_call" \
    'pages rollout' home "$pages_public_call" "$remote_public_call"
}
export LIVE=$PAGES PAGES_MODE= REMOTE_LIVE=$PLAIN REMOTE_MODE= TARGET=$NEXT
forward
cat "$sandbox/recovery.bash" > "$sandbox/failure.bash"
awk '/^prepare_joint_release$/{print; exit} /^source |^setup_joint /{sub(/ && \{$/, ""); print}' \
  "$sandbox/forward.bash" > "$sandbox/capture.bash"
mv "$HOME/remote-preprod-before-joint.images" "$sandbox/first-roll.images"
if REMOTE_MODE=absent bash -eo pipefail "$sandbox/capture.bash"; then exit 1; fi
[[ ! -e $HOME/remote-preprod-before-joint.images ]]
mv "$sandbox/first-roll.images" "$HOME/remote-preprod-before-joint.images"
assert_calls source "inspect $PAGES" "inspect $NEXT" "inspect $PLAIN"

bash -eo pipefail "$sandbox/standalone.bash"
assert_calls 'delete deployment/pages' 'wait --for=delete pod/old' 'apply standalone-pages.yaml' home "$pages_public_call" \
  "inspect $PLAIN" "render TIER=preprod ${PLAIN##*@}" 'preview rollout.yaml' 'apply rollout.yaml' "$remote_public_call" \
  'delete networkpolicy joint-pages-to-postgres --ignore-not-found' home "$pages_public_call"

printf 'retire_joint_postgres_policy\n' >> "$sandbox/failure.bash"
if FAIL_HOME=yes bash -eo pipefail "$sandbox/failure.bash"; then exit 1; fi
assert_calls 'delete networkpolicy joint-pages-to-postgres --ignore-not-found' home joint-pages-to-postgres

printf '%s\n' "$PRIOR" "$PAGES" > "$HOME/remote-preprod-before-joint.images"
cat "$sandbox/recovery.bash" > "$sandbox/failure.bash"
printf 'restore_plain_remote\n' >> "$sandbox/failure.bash"
if bash -eo pipefail "$sandbox/failure.bash"; then exit 1; fi
assert_calls "inspect $PRIOR"

mkdir "$sandbox/renewal"
cp "$JOINT_RELEASE_DIR/"{move.sh,activation.env,rollback-activation.env} "$sandbox/renewal/"
export JOINT_RELEASE_DIR=$sandbox/renewal LIVE=$PRIOR PAGES_MODE=pages REMOTE_LIVE=$PRIOR REMOTE_MODE=remote
forward
TARGET=$PRIOR bash -eo pipefail "$sandbox/renewal.bash"
assert_calls "inspect $PRIOR" "render TIER=joint-preprod ${PRIOR##*@}" env 'preview rollout.yaml' workloads \
  'pages rollout' 'pages pods' 'pages serving' pages-traefik-ingress 'pages rollout' home "$remote_public_call" "$pages_public_call"

for failure in OLD_POD=yes PAGES_STATE=unavailable; do
  if env "$failure" TARGET="$PRIOR" bash -eo pipefail "$sandbox/renewal.bash"; then exit 1; fi
  if grep -qx pages-traefik-ingress "$LOG"; then exit 1; fi
  : > "$LOG"
done
