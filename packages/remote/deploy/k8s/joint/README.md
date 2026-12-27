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
  Read `/functions` in both containers to confirm that each function is serving.
- A compromised Pages container can reach Remote's public listener on localhost
  8080, its admin/diagnostic listener on 9090 and its supervisor on 9091. Both
  containers share a network namespace and the pod's network policy, including
  its PostgreSQL and port 443 egress. The policy cannot filter localhost traffic
  between containers. Remote's application authorization still applies to requests.
  Pages cannot directly read Remote's projected credentials, process environment
  or filesystem through its own mounts or process namespace. Neither container
  receives a ServiceAccount token or shares a writable volume.
- **Memory limits are 384Mi for Remote and 896Mi for Pages**, with worker heap
  caps of 256 MB and 448 MB. Each container requests 128Mi. CPU limits are 500m
  and 1000m, with requests of 100m and 50m, respectively.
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

**In preprod, line C of that file comes first**, because it reads the Deployment `pages`. It also ends
the way back to the old home: the old Deployment, its routes and `pages_return` are deleted. The
conductor accepted this on 22 December, since the content of preprod can be rebuilt. After it, the
only way back is the one below: one function per pod, on the same database.

```bash
cd "$SENTROPIC"                      # the merged commit that contains deploy/k8s/joint
IMAGE_JOINT=sha256:...               # the joint image built from that same commit, not the one of line 2
RELEASE='API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-remote-joint'
export REMOTE_OWNER_USER_ID=...      # as in the last activation of Remote
export REMOTE_PINNED_NODE_ID=...
BEFORE=$(kubectl -n "$NEW_NS" get deployment remote -o jsonpath='{.spec.template.spec.containers[0].image}')
PAGES_BEFORE=$(kubectl -n "$NEW_NS" get deployment pages -o jsonpath='{.spec.template.spec.containers[0].image}')
echo "${BEFORE##*@} ${PAGES_BEFORE##*@}"   # Remote, then Pages: write both down for the way back
kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3
kubectl -n "$NEW_NS" get secret pages-db -o go-template='{{range $name, $_ := .data}}{{$name}}{{"\n"}}{{end}}'
kubectl -n "$NEW_NS" get resourcequota
```

Expected: two digests `sha256:...`; five Secrets; the keys `DATABASE_URL`, `PAGES_V0_IMPORT_COMPLETION_ID`
and `PAGES_V0_IMPORT_DIGEST`; a quota of at least `limits.cpu` 4, `limits.memory` 3Gi, `requests.memory`
1280Mi and `pods` 7 (request K1, item 7). Otherwise stop. A missing required
Pages Secret blocks the Pages container while Remote can start. If `pages-db`
or one of its keys is missing, the Pages checks can fail after startup.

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
Pages stops first, because only one Pages may write at a time:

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
```

Expected: `successfully rolled out`; `pages` and `remote` both `serving`, without restarts
(after one, `lastRestart` gives its cause: `failure`, `memory`, `silence` or `start`);
every check `yes`; `401` from the public address. If Remote is `locked`, the owner unlocks it as usual,
then read `/functions` again until it says `serving`: a locked Remote also looks ready.
If Pages is unready while Remote serves, check the Pages status and events:

```bash
kubectl -n "$NEW_NS" describe pod -l app.kubernetes.io/name=remote
kubectl -n "$NEW_NS" logs deployment/remote -c pages --tail=100
curl -sS --max-time 10 -H 'Accept: text/html' -o /dev/null \
  -w '%{http_code} %{redirect_url}\n' https://preprod.remote.sent-tech.ca/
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

If Pages still fails its checks, use the way back.

## Preprod rehearsal: Pages not ready on purpose, Remote still answers through its public address

Start after both functions pass the rollout checks. The patch causes one
`Recreate` rollout. Keep the undo block ready and run it even if a check fails.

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
curl -sS --max-time 10 -H 'Accept: text/html' -o /dev/null \
  -w '%{http_code} %{redirect_url}\n' https://preprod.remote.sent-tech.ca/
```

Expected for the replacement pod: rollout wait times out, `remote=true` and
`pages=false`. The Remote EndpointSlice reports a ready endpoint and the Pages
EndpointSlice has no ready endpoint. The public Remote request returns HTTP 302
to `https://preprod.remote.sent-tech.ca/auth/login`.

Undo the rehearsal and repeat the rollout checks:

```bash
kubectl -n "$NEW_NS" patch deployment/remote --type=strategic \
  -p '{"spec":{"template":{"spec":{"containers":[{"name":"pages","readinessProbe":{"httpGet":{"path":"/readyz"}}}]}}}}'
kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s
public_mode
```

## Way back: one function per pod

About two minutes. Same database and same files, so nothing is lost. Remote's links are
cut once more. **Never `kubectl rollout undo`**: it brings back an activation whose expiry
may have passed. The rendering issues a new one.

```bash
REMOTE_DIGEST=${BEFORE##*@} make -f packages/remote/Makefile render-remote-preprod TIER=preprod $RELEASE
BUNDLE=...                           # the directory printed by the last line
kubectl apply -f "$BUNDLE/rollout.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s &&
  start_pages "remote-$TIER-joint" on "${PAGES_BEFORE##*@}" && check_home "$NEW_NS" pages on remote
public_mode
```

The plain rollout removes the second container and restores readiness gating
on the Remote Service. Then Pages starts in its own pod and its Service
selects that pod again. The migration is not run again.

Expected: `successfully rolled out` twice, every check `yes`, then `401`. If Pages alone fails,
Remote is already back: repeat `start_pages`, or use `remote-$TIER` with `$IMAGE_PAGES`.
