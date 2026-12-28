# Pages and Remote in one pod

The overlays `joint-preprod` and `joint-prod` are the overlay of their tier plus this
component: one process, one thread per function, in the pod `remote`.
`tests/joint-manifests.test.ts` holds the closed list of what they add to Remote alone.

- **Preprod only.** `joint-prod` is rendered and tested. Nobody applies it before the
  owner opens Remote in production, and it needs more quota there too.
- **Every release and every renewal of Remote now uses the joint tier.** The overlay
  `preprod` removes Pages from the pod while the Service `pages` still points to it.
- **Every roll cuts both functions** for some seconds. Release Pages with Remote's renewal.
- **A ready pod is not proof.** One function is enough for it. If Pages is `refused`, for a missing
  setting for instance, it never starts again by itself and the pod stays ready on Remote alone.
  Read `/functions`.
- **The threads share one process.** Each receives only its own settings, but a thread is
  not a security boundary: code that runs in one can reach the files of the other.
- **The pod may use 1280Mi of memory**, 704 MB of it for the two heaps. With 1Gi, two uploads at the size
  limit passed 85 % in two runs out of eight (910 and 913 MiB). `apps/joint/tests/image/peak.test.ts` measures it.
- Pages keeps no closed list of outgoing addresses here: Remote's rule opens port 443.
- **Before applying any release of Remote**, ask the cluster who holds Pages:

  ```bash
  kubectl -n sentropic-apps-remote-preprod get service pages -o jsonpath='{.spec.selector}'
  ```

  If the answer names `remote`, apply only a `rollout.yaml` whose Deployment sets `JOINT_FUNCTIONS` to
  `pages,remote`. The way back below is the one exception.

## Before the roll

stp-apps does this and what follows, with `bash`, in the terminal where the first block of
`apps/pages/deploy/MOVE.md` (sentropic-apps) was pasted with `TIER=preprod`. It gives
`NEW_NS`, `SENTROPIC`, `APPS`, `remove_pod`, `start_pages`, `check_home` and `public_mode`.

**In preprod, line C of that file comes first**, because it reads the Deployment `pages`. It also ends
the way back to the old home: the old Deployment, its routes and `pages_return` are deleted. The
conductor accepted this on 22 December, since the content of preprod can be rebuilt. After it, the
only way back is the one below: one function per pod, on the same database.

CI no longer builds or publishes a joint image: until the generic cluster-mesh image exists, use a
digest that is already published.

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
1280Mi and `pods` 7 (request K1, item 7). Otherwise stop. Without `pages-session`, `pages-admin` or
`pages-comments`, neither function starts. If `pages-db` or one of its keys is missing, Remote starts
and Pages does not work.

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
public_mode
```

Expected: `successfully rolled out`; `pages` and `remote` both `serving`, without restarts
(after one, `lastRestart` gives its cause: `failure`, `memory`, `silence` or `start`);
every check `yes`; `401` from the public address. If Remote is `locked`, the owner unlocks it as usual,
then read `/functions` again until it says `serving`: a locked Remote also looks ready.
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
  start_pages "remote-$TIER-joint" on "${PAGES_BEFORE##*@}" && check_home "$NEW_NS" pages on remote
public_mode
```

The order matters: Remote alone replaces the shared pod, then Pages starts in its own pod
and its Service selects that pod again. The migration is not run again.

Expected: `successfully rolled out` twice, every check `yes`, then `401`. If Pages alone fails,
Remote is already back: repeat `start_pages`, or use `remote-$TIER` with `$IMAGE_PAGES`.
