# Joint Remote and Pages release

The joint overlays render one installation with Deployments `remote` and `pages`.
Both use the same image digest. Each has one replica, `Recreate`, its own Service
and readiness, a separate network namespace, and its own credentials. Combined
limits are 1500m CPU and 1280Mi. Pages can reach its database, DNS, OIDC and object
storage under its existing egress rules. Direct traffic between the pods is
blocked. Traefik can reach Remote on 8080 and Pages on 8081. Public routes remain
reachable through Traefik, and the health ports are local to each pod for checks.

## Before the roll

Use Bash in the operator terminal set up by [MOVE.md](https://github.com/rhanka/sentropic-apps/blob/main/apps/pages/deploy/MOVE.md)
with `TIER=preprod`. This supplies `NEW_NS`, `SENTROPIC`, `APPS`, `SITE`,
`start_pages`, `check_home` and `public_mode`. Start with Pages serving from
the new namespace and the old Pages Deployment scaled to zero. The joint roll
leaves the old home intact. Line C is postponed to a separate owner decision.
After the joint roll, line W is forbidden and the old Deployment must stay
scaled to zero.

Before any later line C cleanup, adapt its proof to joint mode.
`new_in_use` still targets `deployment/pages -c pages` and checks both routes
and `PAGES_ARTIFACTS=on`. `check_home "$NEW_NS" pages on remote` and
`public_mode` still apply because the Deployment, container and routes keep
their names. Add the Pages `/functions` check on 9092 and confirm the old
Deployment is scaled to zero with no remaining old Pages pods. The line 2
probe on 9091 and standalone overlays do not prove the joint state.

Use this runbook for subsequent releases and Remote activation renewals.
`joint-prod` is for rendering and qualification until the owner opens Remote
in production and the tier has sufficient quota.

```bash
cd "$SENTROPIC"
IMAGE_JOINT=sha256:...               # exactly sha256:<64 lowercase hex digits>
RELEASE=(API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-remote-joint)
export REMOTE_OWNER_USER_ID=...      # from the activation receipt
export REMOTE_PINNED_NODE_ID=...
ROLLBACK_IMAGES="$HOME/remote-$TIER-before-joint.images"
source packages/remote/deploy/k8s/joint/pages-source.sh
image_of() {
  kubectl -n "$NEW_NS" get deployment "$1" -o jsonpath='{.spec.template.spec.containers[0].image}'
}
kubectl -n "$NEW_NS" get deployment remote pages \
  -o jsonpath='{range .items[*]}{.metadata.name} {.spec.selector.matchLabels} {.spec.template.spec.containers[0].image} [{.spec.template.spec.containers[0].env[?(@.name=="JOINT_FUNCTIONS")].value}]{"\n"}{end}'
kubectl -n "$NEW_NS" get resourcequota,limitrange
kubectl -n "$NEW_NS" get networkpolicy -o yaml
kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3
kubectl -n "$NEW_NS" get secret pages-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
```

Check the following before proceeding.

- Selectors are exactly `app.kubernetes.io/name: remote` and
  `app.kubernetes.io/name: pages` on their respective Deployments. Both match
  the live selectors. A plain apply can update both in place.
- Preprod quota is at least 4 CPU, 3Gi limits memory, 1280Mi requests memory
  and seven pods (request K1, item 7). The LimitRange must permit the Pages
  CPU and memory limit-to-request ratios of 20 and 7. On 27 December it set
  defaults only.
- `pages-db` has `DATABASE_URL`, `PAGES_V0_IMPORT_COMPLETION_ID` and
  `PAGES_V0_IMPORT_DIGEST`. PostgreSQL's platform policy admits Remote and
  the existing Pages installation can reach PostgreSQL. The joint bundle
  adds `joint-pages-to-postgres` for Pages on 5432 independently of the
  platform policy. Check for extra policies granting ingress to either
  application pod, since NetworkPolicies are additive.
- First roll: `Service/pages` uses port 8081 and named target `pages`. The
  existing `pages-traefik-ingress` allows both 8080 and 8081 from Traefik.

On the first roll Remote has no `JOINT_FUNCTIONS` and uses a digest from
`sentropic-apps-remote`. Pages either has no `JOINT_FUNCTIONS` and uses
`sentropic-apps-pages` (the 27 December preprod state), or has
`JOINT_FUNCTIONS=pages` and uses `sentropic-apps-remote` (MOVE line 2).
The operator supplies the exact current Pages image reference and its source
revision. For the 27 December preprod state, use the pair below. For a renewal,
supply the full live joint image reference and set `LIVE_PAGES_REVISION=label`
so the check reads the source revision from that digest.

```bash
LIVE_PAGES_IMAGE=ghcr.io/rhanka/sentropic-apps-pages@sha256:84b4849dc48eb9e5f1313dff7e3bff0bd9796708038c72bc6846deca64933d25
LIVE_PAGES_REVISION=21fef8969c
check_pages_source "$APPS" "$NEW_NS" "$LIVE_PAGES_IMAGE" "$LIVE_PAGES_REVISION" "$IMAGE_JOINT"
```

The read-only check compares the supplied image to the available live Pages
Deployment. Buildx reads `ca.sent-tech.pages.live-source` from the exact
candidate digest's registry image config without starting a container. Every
platform must agree on the full sentropic-apps commit. Git must know both
commits and `git -C "$APPS" merge-base --is-ancestor <live> <declared>` must
succeed. Any error, missing label, unknown commit, or ancestry failure stops
the roll before any apply, including dry-run. Update the local checkout with
the needed commits and rerun the gate if Git cannot resolve them.

On the first roll, save the verified full references once, in Remote/Pages order.

```bash
BEFORE=$(image_of remote) && [ "$LIVE_PAGES_IMAGE" = "$(image_of pages)" ] &&
  (umask 077; set -o noclobber; printf '%s\n' "$BEFORE" "$LIVE_PAGES_IMAGE" > "$ROLLBACK_IMAGES")
```

On the first and later renewals both Deployments already exist, show
`[remote]` and `[pages]` respectively, and share a digest. Save that working
joint image in a new private file for each renewal and keep the original image pair
for a return to standalone releases. Recover the original pair from the first
roll's handoff if the file is missing. If the live state differs, stop before
applying and identify the active Pages writer.

```bash
[ "$LIVE_PAGES_REVISION" = label ] &&
  [ "$LIVE_PAGES_IMAGE" = "$(image_of remote)" ] &&
  [ "$LIVE_PAGES_IMAGE" = "$(image_of pages)" ] &&
  RENEWAL_IMAGES=$(umask 077; mktemp "$HOME/remote-$TIER-before-renewal.images.XXXXXXXX") &&
  printf '%s\n' "$LIVE_PAGES_IMAGE" > "$RENEWAL_IMAGES" &&
  printf 'Rollback image file: %s\n' "$RENEWAL_IMAGES"
```

Record the private file path with the release receipt before starting the apply.

## Roll and check

```bash
REMOTE_DIGEST=$IMAGE_JOINT make -f packages/remote/Makefile render-remote-preprod TIER=joint-preprod "${RELEASE[@]}"
BUNDLE=...                           # directory reported by Make
render_objects() (
  set -o pipefail
  kubectl create --dry-run=client --validate=false -f "$1" -o json |
    jq -es '[.[] | if .kind == "List" then .items[] else . end]'
)
inspect_release() (
  set -o pipefail
  local desired
  desired=$(render_objects "$1") || return 1
  if [[ -n ${2:-} ]] && ! jq -e --arg image "ghcr.io/rhanka/sentropic-apps-remote@$2" '
    [.[] | select(.kind == "Deployment") | .metadata.name as $name
      | .spec.template.spec.containers[] | [$name, .name, .image]]
    | sort == [["pages","pages",$image],["remote","remote",$image]]' <<< "$desired" >/dev/null; then
    echo 'STOP: both rendered Deployments must pin the checked digest' >&2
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
check_pages_source "$APPS" "$NEW_NS" "$LIVE_PAGES_IMAGE" "$LIVE_PAGES_REVISION" "$IMAGE_JOINT" &&
  inspect_release "$BUNDLE/rollout.yaml" "$IMAGE_JOINT" &&
  kubectl apply --dry-run=server -f "$BUNDLE/rollout.yaml" -o name
```

The inspection lists each explicit env name and its source and lists the
`envFrom` sources. It prints reference metadata only for Secrets and marks
literal sources without printing their values. Stop on any name absent from
the matching rendered container. Client-side apply can preserve an imperative
entry such as `PAGES_ARTIFACTS` or `REMOTE_TRUNK_LINK_QUERY`. Confirm the
ConfigMap or application default restores the intended behavior before
explicitly removing such an override, then wait for the affected Deployment
and rerun preflight.

Inspect the rendered Deployments for one replica, `Recreate`, one container each,
the same pinned image and the correct probes and credentials.
Pause standalone Remote and Pages releases into this namespace before the
joint apply. Use this bundle for renewals while it owns the release. It takes over
`Deployment/pages`, `Service/pages`, `ConfigMap/pages-v0` (with its existing
content hash), and policies `pages-egress` and `pages-traefik-ingress`. It
replaces the ingress allowance for 8080/8081 with 8081 only. Apply that final
policy separately after the rest of the bundle succeeds. A multi-object
`kubectl apply` can continue after an object error. This ordering keeps the
old pod reachable on 8080 if the apply fails before or at `Deployment/pages`.
The existing named Service port follows either pod. The platform
continues to own routes `pages-site` and `pages-content`, their TLS Secrets,
and Middleware `pages-content-permissions`.
Existing Pages Secrets remain inputs. The standalone overlay has no other
objects. Keep its old ReplicaSet for Kubernetes to garbage-collect as history.

Run outside the backup window and when no Pages copy is running.

```bash
apply_joint_rollout() (
  set -o pipefail
  local objects
  objects=$(render_objects "$1") || return 1
  local ingress='(.kind == "NetworkPolicy" and .metadata.name == "pages-traefik-ingress")'
  jq -e "{apiVersion:\"v1\", kind:\"List\", items: map(select($ingress | not))}" <<< "$objects" |
    kubectl apply -f - &&
    jq -e ".[] | select($ingress)" <<< "$objects" | kubectl apply -f -
)
check_pages_source "$APPS" "$NEW_NS" "$LIVE_PAGES_IMAGE" "$LIVE_PAGES_REVISION" "$IMAGE_JOINT" &&
  inspect_release "$BUNDLE/rollout.yaml" "$IMAGE_JOINT" &&
  kubectl -n "$NEW_NS" delete job remote-migration --ignore-not-found --wait=true &&
  kubectl apply --dry-run=server -f "$BUNDLE/migration.yaml" &&
  kubectl apply -f "$BUNDLE/migration.yaml" &&
  kubectl -n "$NEW_NS" wait --for=condition=complete job/remote-migration --timeout=600s &&
  check_pages_source "$APPS" "$NEW_NS" "$LIVE_PAGES_IMAGE" "$LIVE_PAGES_REVISION" "$IMAGE_JOINT" &&
  apply_joint_rollout "$BUNDLE/rollout.yaml"
```

`Recreate` terminates the previous Pages pod before starting its replacement.
Use the existing Deployment throughout. On expiry-only renewals with the same
digest, only Remote rolls. Each rollout can be checked independently, including
when the other one fails. If the final policy apply fails, keep standalone
releases paused. Once the candidate Pages is available, set the live image to
its verified full reference and the live revision to `label`, rerun the source
and env checks against the same bundle, and retry `apply_joint_rollout`. If
Pages cannot become available, use the saved image rollback.

```bash
remote_public() {
  curl -sS --max-time 10 -H 'Accept: text/html' -o /dev/null \
    -w '%{http_code} %{redirect_url}\n' https://preprod.remote.sent-tech.ca/
}
check_function() {
  kubectl -n "$NEW_NS" exec "deployment/$1" -c "$1" -- node -e \
    'fetch("http://127.0.0.1:" + process.argv[1] + "/functions").then(async r => {
      if (!r.ok) process.exitCode = 1;
      console.log(await r.text());
    }).catch(() => { process.exitCode = 1; })' "$2"
}
kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s
kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s
check_function remote 9091
check_function pages 9092
check_home "$NEW_NS" pages on remote
remote_public
public_mode                           # https://preprod.pages.sent-tech.ca/upload/publish
```

Expect each function alone, `serving` without restarts, and every home check
`yes`. An owner must unlock Remote if it reports `locked`. Public Remote
returns 302 to `https://preprod.remote.sent-tech.ca/auth/login` and public Pages
returns 401. If Pages stalls, inspect
`kubectl -n "$NEW_NS" describe pod -l app.kubernetes.io/name=pages` and
`kubectl -n "$NEW_NS" logs deployment/pages --tail=100`. Correct any missing
keys and restart only Pages if its environment must be reloaded. Check Remote's
public address independently. Sample Pages RSS and restarts during uploads in
preprod, for example with `kubectl -n "$NEW_NS" top pod -l app.kubernetes.io/name=pages --containers`.

Remote's 384Mi container limit with a 256 MB worker heap is unmeasured. Under
representative preprod peak Remote traffic, record the container cgroup's
`memory.peak` and `memory.events` alongside supervisor memory cuts and pod
restart/termination reasons. Qualify the settings only if the observed peak
leaves headroom below 384Mi with no OOM kills or memory-related restarts or
supervisor cuts under that load. Otherwise revisit the budget before promotion.

## Rehearsal: Pages stopped on purpose, Remote still answers

Use a preprod maintenance window and keep the undo command ready. Wait until
there are no Pages pods, then check that the Pages public address is unavailable
and Remote still returns the same 302. Run the undo even if a check fails.

```bash
kubectl -n "$NEW_NS" scale deployment/pages --replicas=0 &&
  kubectl -n "$NEW_NS" wait --for=delete pod -l app.kubernetes.io/name=pages --timeout=180s
kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=pages
public_mode
remote_public
```

Undo the stop, then repeat the checks.

```bash
kubectl -n "$NEW_NS" scale deployment/pages --replicas=1 &&
  kubectl -n "$NEW_NS" rollout status deployment/pages --timeout=180s
check_function pages 9092
check_home "$NEW_NS" pages on remote
public_mode
remote_public
```

## Way back

Use a fresh activation, never `kubectl rollout undo`. Keep the current database,
files and routes, and keep the old namespace's Pages stopped. These rollback
commands restore only the exact images captured from the previously working
release. A new candidate always goes through the forward source gate. A failed
migration must be resolved before any rollout.

If a renewal fails, recover `RENEWAL_IMAGES` from that renewal's receipt.
`Recreate` protects the existing Pages Deployment even if the failed apply only
updated one Deployment.

```bash
IFS= read -r PREVIOUS_JOINT_IMAGE < "${RENEWAL_IMAGES:?missing prior joint image file}" &&
  [[ $PREVIOUS_JOINT_IMAGE =~ ^ghcr\.io/rhanka/sentropic-apps-remote@sha256:[0-9a-f]{64}$ ]] &&
  REMOTE_DIGEST=${PREVIOUS_JOINT_IMAGE##*@} make -f packages/remote/Makefile render-remote-preprod TIER=joint-preprod "${RELEASE[@]}"
BUNDLE=...                           # fresh bundle using the prior joint digest
inspect_release "$BUNDLE/rollout.yaml" "${PREVIOUS_JOINT_IMAGE##*@}" &&
  kubectl apply --dry-run=server -f "$BUNDLE/rollout.yaml" &&
  apply_joint_rollout "$BUNDLE/rollout.yaml"
```

Run both rollout and public checks again.

To return to the pre-joint releases after a first roll, partial apply, or
renewal, use the original saved pair. Restore Pages independently of Remote's
rollout, then restore Remote in a separate command. Select the external Pages
overlay by its saved image repository. Do not rerun the migration for an
image rollback.

```bash
read_rollback_images() {
  local digest='sha256:[0-9a-f]{64}'
  { IFS= read -r BEFORE && IFS= read -r PAGES_BEFORE; } < "$ROLLBACK_IMAGES" &&
    [[ $BEFORE =~ ^ghcr\.io/rhanka/sentropic-apps-remote@$digest$ ]] || return 1
  case ${PAGES_BEFORE%@*} in
    ghcr.io/rhanka/sentropic-apps-pages) PAGES_OVERLAY="remote-$TIER" ;;
    ghcr.io/rhanka/sentropic-apps-remote) PAGES_OVERLAY="remote-$TIER-joint" ;;
    *) return 1 ;;
  esac
  [[ ${PAGES_BEFORE##*@} =~ ^$digest$ ]]
}
read_rollback_images &&
  start_pages "$PAGES_OVERLAY" on "${PAGES_BEFORE##*@}" &&
  check_home "$NEW_NS" pages on remote &&
  public_mode
```

`start_pages` waits for the joint Pages pod to disappear before applying the
standalone render, and restores the standalone ingress policy in place. It
accepts the same templates on a retry if Pages was already stopped.

```bash
read_rollback_images &&
  REMOTE_DIGEST=${BEFORE##*@} make -f packages/remote/Makefile render-remote-preprod TIER=preprod "${RELEASE[@]}"
BUNDLE=...                           # fresh plain bundle
kubectl apply --dry-run=server -f "$BUNDLE/rollout.yaml" &&
  kubectl apply -f "$BUNDLE/rollout.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s &&
  remote_public
```

Keep `joint-pages-to-postgres` until the platform policy independently admits
the restored Pages pod. The command below proves a same-namespace peer with
matching labels and TCP 5432 in `postgres-ingress` against the current Pages
and PostgreSQL templates. If the policy uses a different selector form or the
proof fails, retain the additive policy until the platform owner supplies a
matching proof. A successful connection while the additive policy is present
cannot prove the platform allowance by itself.

```bash
(
  set -o pipefail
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
            and (.podSelector | matches($pages))))' &&
    kubectl -n "$NEW_NS" delete networkpolicy joint-pages-to-postgres --ignore-not-found &&
    check_home "$NEW_NS" pages on remote &&
    public_mode
)
```

Return ownership of the five Pages objects to the standalone release once the
checks pass. If PostgreSQL checks fail after removal, restore the additive
policy before handoff using the saved joint bundle directory.

```bash
(
  set -o pipefail
  render_objects "${SAVED_JOINT_BUNDLE:?missing joint bundle}/rollout.yaml" |
    jq -e '.[] | select(.kind == "NetworkPolicy" and .metadata.name == "joint-pages-to-postgres")' |
    kubectl apply -f -
)
```
