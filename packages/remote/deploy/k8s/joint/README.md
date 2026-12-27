# Pages and Remote in one pod

The overlays `joint-preprod` and `joint-prod` add this component to the overlay
of their tier. The pod `remote` runs two containers from the same joint image,
`remote` first and `pages` second.
`tests/joint-manifests.test.ts` holds the closed list of what they add to Remote alone.

- **Preprod only.** `joint-prod` is rendered and tested. Nobody applies it before the
  owner opens Remote in production, and it needs more quota there too.
- **Every release and every renewal of Remote now uses the joint tier.** The overlay
  `preprod` removes Pages from the pod while the Service `pages` still points to it.
- **Every roll cuts both functions** for some seconds. Release Pages with Remote's renewal.
- **Rollout status waits for both containers.** The joint Service `remote` publishes
  endpoints even when the pod is unready. The Service `pages` waits for pod readiness.
  A failed `rollout status` does not mean Remote is down. Read `/functions` in both
  containers and query Remote's public address directly.
- Both containers share a network namespace and the pod's network policy, including
  its PostgreSQL and port 443 egress. From Pages, port 9090 answers unauthenticated
  health GETs only (`/livez`, `/startupz`, `/readyz`, `/readyz/control`, `/healthz/control`).
  The same applies to the supervisor ports 9091 and 9092 (`/livez`, `/startupz`,
  `/readyz`, `/functions`, `/heap`). Pages can read health and control state through
  these endpoints and take no actions through them. This exposure is an accepted risk.
- A compromised Pages container can reach Remote's public listener on localhost
  8080 without going through Traefik. Remote's application authorization still
  applies. When Remote restarts and releases 8080, a hostile Pages process can
  bind it, receive public Remote traffic including session cookies and passkey
  requests, and prevent Remote from binding on restart. The Remote Service
  continues routing to the pod. Pages can also bind 9090 or 9091 whenever they are
  free. This is a known limit of running both containers in one pod.
  Pages cannot directly read Remote's projected credentials, process environment
  or filesystem through its own mounts or process namespace. Neither container
  receives a ServiceAccount token or shares a writable volume.
- **Memory limits are 384Mi for Remote and 896Mi for Pages**, with worker heap
  caps of 256 MB and 448 MB. Each container requests 128Mi. CPU limits are 500m
  and 1000m, with requests of 100m and 50m, respectively. Pages-only memory use
  under the 896Mi limit is unmeasured. Sample it during representative preprod
  traffic, including uploads, while watching Pages for restarts.

  ```bash
  kubectl -n sentropic-apps-remote-preprod top pod -l app.kubernetes.io/name=remote --containers
  ```
- **Before applying any release of Remote**, ask the cluster who holds Pages:

  ```bash
  kubectl -n sentropic-apps-remote-preprod get service pages -o jsonpath='{.spec.selector}'
  ```

  If the answer names `remote`, use the joint render for renewals. Verify that
  the Deployment lists `remote` then `pages`, each with its own name in
  `JOINT_FUNCTIONS`. Use the plain render for the way back below.

## Before the roll

stp-apps does this and what follows, with `bash`, in the terminal where the first block of
`apps/pages/deploy/MOVE.md` (sentropic-apps) was pasted with `TIER=preprod`. It gives
`NEW_NS`, `SENTROPIC`, `APPS`, `remove_pod`, `start_pages`, `check_home` and `public_mode`.

**Before the first joint roll, line C of that file comes first**, because it reads the separate
Deployment `pages`. It also ends the way back to the old home: the old Deployment, its routes and
`pages_return` are deleted. The conductor accepted this on 22 December, since the content of
preprod can be rebuilt. The rollback below keeps both functions on the same database.

```bash
cd "$SENTROPIC"                      # the merged commit that contains deploy/k8s/joint
IMAGE_JOINT=sha256:...               # the joint image built from that same commit, not the one of line 2
RELEASE='API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-remote-joint'
export REMOTE_OWNER_USER_ID=...      # as in the last activation of Remote
export REMOTE_PINNED_NODE_ID=...
ROLLBACK_IMAGES="$HOME/remote-$TIER-before-joint.images"
remote_public() {
  curl -sS --max-time 10 -H 'Accept: text/html' -o /dev/null \
    -w '%{http_code} %{redirect_url}\n' https://preprod.remote.sent-tech.ca/
}

kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3
kubectl -n "$NEW_NS" get secret pages-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
kubectl -n "$NEW_NS" get resourcequota
kubectl -n "$NEW_NS" get limitrange -o yaml
```

Verify all five Secrets and the keys `DATABASE_URL`, `PAGES_V0_IMPORT_COMPLETION_ID`
and `PAGES_V0_IMPORT_DIGEST`. Require a quota of at least `limits.cpu` 4, `limits.memory` 3Gi, `requests.memory`
1280Mi and `pods` 7 (request K1, item 7). Stop if any check fails or the LimitRange
rejects the container settings, including Pages' limit-to-request ratios of 20
for CPU and 7 for memory. Preprod had defaults only on 27 December. A missing required
Pages Secret blocks the Pages container while Remote can start. If `pages-db`
or one of its keys is missing, the Pages checks can fail after startup.

On the first roll, record the full live image references, in Remote/Pages order,
before deleting the Pages Deployment. Inspect the settings alongside the images.

```bash
kubectl -n "$NEW_NS" get deployment remote pages \
  -o jsonpath='{range .items[*]}{.metadata.name} {.spec.template.spec.containers[0].image} [{.spec.template.spec.containers[0].env[?(@.name=="JOINT_FUNCTIONS")].value}]{"\n"}{end}'
```

Require digest-pinned references. Remote must be on its last working plain
release (Remote repository, `[]`). Pages can be standalone (Pages repository,
`[]`, as in preprod on 27 December) or Pages-only joint (Remote repository,
`[pages]`, after line 2). Save the references only after checking that output.

```bash
BEFORE=$(kubectl -n "$NEW_NS" get deployment remote -o jsonpath='{.spec.template.spec.containers[0].image}') &&
  PAGES_BEFORE=$(kubectl -n "$NEW_NS" get deployment pages -o jsonpath='{.spec.template.spec.containers[0].image}') &&
  (set -o noclobber; printf '%s\n' "$BEFORE" "$PAGES_BEFORE" > "$ROLLBACK_IMAGES")
```

Keep this file accessible to the next operator. On the first renewal after the
roll and on later joint renewals, Remote already runs the joint image and there
is no standalone Pages Deployment. Use the saved pair from before the first
roll. If the file is missing, recover the exact pair from the first roll's
handoff before proceeding. The live joint Remote image cannot boot in the plain
overlay, which does not set `JOINT_FUNCTIONS`.

## Roll

```bash
REMOTE_DIGEST=$IMAGE_JOINT make -f packages/remote/Makefile render-remote-preprod TIER=joint-preprod $RELEASE
BUNDLE=...                           # the directory printed by the last line
kubectl apply --dry-run=server -f "$BUNDLE/migration.yaml" -f "$BUNDLE/rollout.yaml"
kubectl -n "$NEW_NS" delete job remote-migration --ignore-not-found --wait=true
kubectl apply -f "$BUNDLE/migration.yaml" &&
  kubectl -n "$NEW_NS" wait --for=condition=complete job/remote-migration --timeout=600s
```

Never while a Pages copy runs: the Job fails if another schema changes meanwhile.
Expected: no error, then `condition met`. Otherwise stop: nothing has changed for users.
On the first roll, stop standalone Pages before applying the joint bundle so
only one Pages can write at a time. On joint renewals, `remove_pod` finds no
standalone Pages pod, and `Recreate` stops the previous joint pod first.

```bash
remove_pod && kubectl apply -f "$BUNDLE/rollout.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s
```

After the rollout, or if the wait times out, check each function:

```bash
kubectl -n "$NEW_NS" exec deployment/remote -c remote -- node -e \
  'fetch("http://127.0.0.1:9091/functions").then((r) => r.text()).then(console.log)'
kubectl -n "$NEW_NS" exec deployment/remote -c pages -- node -e \
  'fetch("http://127.0.0.1:9092/functions").then((r) => r.text()).then(console.log)'
kubectl -n "$NEW_NS" exec -i deployment/remote -c pages -- node --input-type=module - on remote \
  < "$APPS/apps/pages/deploy/check-home.mjs"
public_mode
remote_public
```

Expected: `successfully rolled out`; `pages` and `remote` both `serving`, without restarts
(after one, `lastRestart` gives its cause: `failure`, `memory`, `silence` or `start`);
every check `yes`; public Pages returns `401` and public Remote returns `302`
to `https://preprod.remote.sent-tech.ca/auth/login`. If Remote is `locked`, the owner unlocks it as usual,
then read `/functions` again until it says `serving`: a locked Remote also looks ready.
If Pages is unready while Remote serves, check the Pages status and events:

```bash
kubectl -n "$NEW_NS" describe pod -l app.kubernetes.io/name=remote
kubectl -n "$NEW_NS" logs deployment/remote -c pages --tail=100
remote_public
```

Remote's signed-out page should redirect to `/auth/login`. Pages stays out of
its Service until the pod is ready. Restore any missing Pages Secret or key
and rerun both checks. If Pages already started with incorrect Secret values,
restart the pod during the maintenance window after correcting the Secret and
confirming that the activation is still valid. A pod replacement briefly
interrupts Remote. For an expired activation, render a fresh joint bundle.

```bash
kubectl -n "$NEW_NS" rollout restart deployment/remote
kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s
```

Repeat the function and public address checks after the restart. If Pages still
fails its checks, use the way back.

## Preprod rehearsal: Pages not ready on purpose, Remote still answers through its public address

Start after both functions pass the rollout checks. The patch and its undo each
cause a `Recreate` rollout. Public Pages is down from the first replacement
until Pages is ready after the undo. Remote is briefly interrupted during each
replacement. Keep the undo block ready and run it even if a check fails.

```bash
NEW_NS=sentropic-apps-remote-preprod
kubectl -n "$NEW_NS" patch deployment/remote --type=strategic \
  -p '{"spec":{"template":{"spec":{"containers":[{"name":"pages","readinessProbe":{"httpGet":{"path":"/readiness-rehearsal"}}}]}}}}'
kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=90s
kubectl -n "$NEW_NS" get pod -l app.kubernetes.io/name=remote \
  -o jsonpath='{range .items[*].status.containerStatuses[*]}{.name}={.ready}{"\n"}{end}'
for service in remote pages; do
  kubectl -n "$NEW_NS" get endpointslice -l "kubernetes.io/service-name=$service" \
    -o jsonpath='{range .items[*].endpoints[*]}{.targetRef.name}={.conditions.ready}{"\n"}{end}'
done
public_mode
remote_public
```

Expected for the replacement pod: rollout wait times out, `remote=true` and
`pages=false`. The Remote EndpointSlice reports a ready endpoint. The Pages
EndpointSlice has no ready endpoint and public Pages is unavailable.
The public Remote request returns HTTP 302
to `https://preprod.remote.sent-tech.ca/auth/login`.

Undo the rehearsal and repeat the rollout checks:

```bash
kubectl -n "$NEW_NS" patch deployment/remote --type=strategic \
  -p '{"spec":{"template":{"spec":{"containers":[{"name":"pages","readinessProbe":{"httpGet":{"path":"/readyz"}}}]}}}}'
kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s
public_mode
remote_public
```

## Way back: one function per pod

About two minutes. Same database and same files, so nothing is lost. Remote's links are
cut once more. **Never `kubectl rollout undo`**: it brings back an activation whose expiry
may have passed. The rendering issues a new one.

Use the full image references saved before the first joint roll, even if that
roll failed after deleting `deployment/pages`. Select the Pages overlay by the
recorded repository. Stop before applying anything if either reference is
missing or invalid.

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
  REMOTE_DIGEST=${BEFORE##*@} make -f packages/remote/Makefile render-remote-preprod TIER=preprod $RELEASE
```

After a successful render, use the bundle it printed.

```bash
BUNDLE=...                           # the directory printed by the last line
kubectl apply -f "$BUNDLE/rollout.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s &&
  start_pages "$PAGES_OVERLAY" on "${PAGES_BEFORE##*@}" && check_home "$NEW_NS" pages on remote
public_mode
remote_public
```

The plain rollout removes the second container and restores readiness gating
on the Remote Service. Then Pages starts in its own pod and its Service
selects that pod again. The migration is not run again.

Expected: `successfully rolled out` twice, every check `yes`, public Pages returns
`401`, and public Remote returns `302` to `https://preprod.remote.sent-tech.ca/auth/login`.
If only Pages fails, repeat `start_pages` with the same overlay and recorded digest.
