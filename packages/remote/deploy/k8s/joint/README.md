# Pages and Remote in one pod

The overlays `joint-preprod` and `joint-prod` are the overlay of their tier plus this
component: one process, one thread per function, in the pod `remote`.
`tests/joint-manifests.test.ts` holds the closed list of what they add to Remote alone.

- **Preprod only.** `joint-prod` is rendered and tested. Nobody applies it before the
  owner opens Remote in production, and it needs more quota there too.
- **Every release and every renewal of Remote now uses the joint tier.** The overlay
  `preprod` removes Pages from the pod while the Service `pages` still points to it.
- **Every roll cuts both functions** for some seconds. Release Pages with Remote's renewal.
- **A ready pod is not proof.** One function is enough for it. Read `/functions`.
- **The threads share one process.** Each receives only its own settings, but a thread is
  not a security boundary: code that runs in one can reach the files of the other.
- Pages keeps no closed list of outgoing addresses here: Remote's rule opens port 443.

## Before the roll

stp-apps does this and what follows, with `bash`, in the terminal where the first block of
`apps/pages/deploy/MOVE.md` (sentropic-apps) was pasted with `TIER=preprod`. It gives
`NEW_NS`, `SENTROPIC`, `APPS`, `IMAGE_JOINT`, `remove_pod`, `start_pages` and `check_home`.
Line C of that file reads the Deployment `pages`: finish it before this roll.

```bash
cd "$SENTROPIC"                      # the merged commit whose joint image is IMAGE_JOINT
RELEASE='API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-remote-joint'
export REMOTE_OWNER_USER_ID=...      # as in the last activation of Remote
export REMOTE_PINNED_NODE_ID=...
BEFORE=$(kubectl -n "$NEW_NS" get deployment remote -o jsonpath='{.spec.template.spec.containers[0].image}')
echo "${BEFORE##*@}"                 # Remote alone: write it down, the way back needs it
kubectl -n "$NEW_NS" get secret -o name pages-db pages-session pages-comments pages-admin pages-v1-s3
kubectl -n "$NEW_NS" get resourcequota
```

Expected: a digest `sha256:...`; five Secrets; limits of at least 4 CPU and 3Gi. Otherwise
stop: a missing Secret would keep both functions down.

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
kubectl -n "$NEW_NS" exec deployment/remote -c remote -- node -e \
  'fetch("http://127.0.0.1:9091/functions").then((r) => r.text()).then(console.log)'
kubectl -n "$NEW_NS" exec -i deployment/remote -c remote -- node --input-type=module - on remote \
  < "$APPS/apps/pages/deploy/check-home.mjs"
```

Expected: `successfully rolled out`; `pages` and `remote` both `serving`, without restarts;
every check `yes`. `locked` for Remote asks the owner for the usual unlock.
Otherwise go back.

## Way back: one function per pod

About two minutes. Same database and same files, so nothing is lost. Remote's links are
cut once more. **Never `kubectl rollout undo`**: it brings back an activation whose expiry
may have passed. The rendering issues a new one.

```bash
REMOTE_DIGEST=${BEFORE##*@} make -f packages/remote/Makefile render-remote-preprod TIER=preprod $RELEASE
BUNDLE=...                           # the directory printed by the last line
kubectl apply -f "$BUNDLE/rollout.yaml" &&
  kubectl -n "$NEW_NS" rollout status deployment/remote --timeout=180s &&
  start_pages "remote-$TIER-joint" on "$IMAGE_JOINT" && check_home "$NEW_NS" pages on remote
```

The order matters: Remote alone replaces the shared pod, then Pages starts in its own pod
and its Service selects that pod again. The migration is not run again.

Expected: `successfully rolled out` twice and every check `yes`. If Pages alone fails,
Remote is already back: repeat `start_pages`, or use `remote-$TIER` with `$IMAGE_PAGES`.
