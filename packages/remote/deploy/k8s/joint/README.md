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
`start_pages`, `check_home` and `public_mode`. Finish the move through line C
before taking over this release. Line C closes the return to the old namespace.
Use this runbook for subsequent releases and Remote activation renewals.
`joint-prod` is for rendering and qualification until the owner opens Remote
in production and the tier has sufficient quota.

```bash
cd "$SENTROPIC"
IMAGE_JOINT=sha256:...               # qualified joint image
RELEASE=(API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-remote-joint)
export REMOTE_OWNER_USER_ID=...      # from the activation receipt
export REMOTE_PINNED_NODE_ID=...
ROLLBACK_IMAGES="$HOME/remote-$TIER-before-joint.images"
inspect_release() {
  kubectl -n "$NEW_NS" get deployment remote pages \
    -o jsonpath='{range .items[*]}{.metadata.name} {.spec.selector.matchLabels} {.spec.template.spec.containers[0].image} [{.spec.template.spec.containers[0].env[?(@.name=="JOINT_FUNCTIONS")].value}]{"\n"}{end}'
}
image_of() {
  kubectl -n "$NEW_NS" get deployment "$1" -o jsonpath='{.spec.template.spec.containers[0].image}'
}
inspect_release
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

On the first roll Remote has no `JOINT_FUNCTIONS` and uses a digest from
`sentropic-apps-remote`. Pages either has no `JOINT_FUNCTIONS` and uses
`sentropic-apps-pages` (the 27 December preprod state), or has
`JOINT_FUNCTIONS=pages` and uses `sentropic-apps-remote` (MOVE line 2).
Record the verified full references once, in Remote/Pages order.

```bash
BEFORE=$(image_of remote) && PAGES_BEFORE=$(image_of pages) &&
  (umask 077; set -o noclobber; printf '%s\n' "$BEFORE" "$PAGES_BEFORE" > "$ROLLBACK_IMAGES")
```

On the first and later renewals both Deployments already exist, show
`[remote]` and `[pages]` respectively, and share a digest. Save that working
joint digest separately and keep the original image pair
for a return to standalone releases. Recover the original pair from the first
roll's handoff if the file is missing. If the live state differs, stop before
applying and identify the active Pages writer.

```bash
JOINT_BEFORE=$(image_of remote) && [ "$JOINT_BEFORE" = "$(image_of pages)" ] &&
  PREVIOUS_JOINT=${JOINT_BEFORE##*@}
```

## Roll and check

```bash
REMOTE_DIGEST=$IMAGE_JOINT make -f packages/remote/Makefile render-remote-preprod TIER=joint-preprod "${RELEASE[@]}"
BUNDLE=...                           # directory reported by Make
kubectl apply --dry-run=server -f "$BUNDLE/rollout.yaml" -o yaml
```

Inspect the dry-run Deployments for one replica, `Recreate`, one container each,
the same pinned image and the correct probes and credentials.
Pause standalone Remote and Pages releases into this namespace before the
joint apply. Use this bundle for renewals while it owns the release. It takes over
`Deployment/pages`, `Service/pages`, `ConfigMap/pages-v0` (with its existing
content hash), and policies `pages-egress` and `pages-traefik-ingress`. It
replaces the ingress allowance for 8080/8081 with 8081 only. The platform
continues to own routes `pages-site` and `pages-content`, their TLS Secrets,
and Middleware `pages-content-permissions`.
Existing Pages Secrets remain inputs. The standalone overlay has no other
objects. Keep its old ReplicaSet for Kubernetes to garbage-collect as history.

Run outside the backup window and when no Pages copy is running.

```bash
kubectl -n "$NEW_NS" delete job remote-migration --ignore-not-found --wait=true &&
  kubectl apply --dry-run=server -f "$BUNDLE/migration.yaml" &&
  kubectl apply -f "$BUNDLE/migration.yaml" &&
  kubectl -n "$NEW_NS" wait --for=condition=complete job/remote-migration --timeout=600s &&
  kubectl apply -f "$BUNDLE/rollout.yaml"
```

`Recreate` terminates the previous Pages pod before starting its replacement.
Use the existing Deployment throughout. On expiry-only renewals with the same
digest, only Remote rolls. Each rollout can be checked independently, including
when the other one fails.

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
files and routes. If the first renewal fails and the previous joint release
was healthy, use its saved digest. `Recreate` protects the existing Pages
Deployment even if the failed apply only updated one Deployment. A failed
migration must be resolved before any rollout.

```bash
REMOTE_DIGEST=${PREVIOUS_JOINT:?missing prior joint digest} make -f packages/remote/Makefile render-remote-preprod TIER=joint-preprod "${RELEASE[@]}"
BUNDLE=...                           # fresh bundle using the prior joint digest
kubectl apply --dry-run=server -f "$BUNDLE/rollout.yaml" &&
  kubectl apply -f "$BUNDLE/rollout.yaml"
```

Run both rollout and public checks again.

To return to the pre-joint releases after a first roll, partial apply, or
renewal, use the saved pair. Render the plain Remote bundle with the saved
plain image. Select the external Pages overlay by its saved image repository.
Run the blocks in order and stop if a command in an `&&` chain fails before
retrying. Do not rerun the migration for an image rollback.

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
  REMOTE_DIGEST=${BEFORE##*@} make -f packages/remote/Makefile render-remote-preprod TIER=preprod "${RELEASE[@]}"
```

```bash
BUNDLE=...                           # fresh plain bundle
kubectl apply --dry-run=server -f "$BUNDLE/rollout.yaml" &&
  kubectl apply -f "$BUNDLE/rollout.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s &&
  start_pages "$PAGES_OVERLAY" on "${PAGES_BEFORE##*@}" &&
  check_home "$NEW_NS" pages on remote
```

`start_pages` waits for the joint Pages pod to disappear before applying the
standalone render, and restores the standalone ingress policy in place. It
accepts the same templates on a retry if Pages was already stopped. Verify the
platform's pre-existing PostgreSQL ingress allowance for standalone Pages
before removing the joint policy.

```bash
kubectl -n "$NEW_NS" delete networkpolicy joint-pages-to-postgres --ignore-not-found
check_home "$NEW_NS" pages on remote
public_mode
remote_public
```

Return ownership of the five Pages objects to the standalone release once the
checks pass. If PostgreSQL checks fail after removal, restore just the
`joint-pages-to-postgres` policy from the joint bundle before handoff.
