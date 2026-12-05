# Postgres volume expansion (immutable claim template)

## Preflight: the ordered checklist (read this first)

The branch that carries these manifests breaks a tier's CD if it is merged or
applied before the tier is prepared. A single `deploy-preprod` run applies
`overlays/preprod`, which contains two things the live cluster does not accept
yet:

- the 5Gi `volumeClaimTemplates` entry, which fails the whole `StatefulSet`
  update when the live claim was not resized first (elsewhere in this file);
- the `postgres-app-dbs-v1` Job, which needs `PAGES_APP_PASSWORD`,
  `PAGES_REHEARSAL_PASSWORD` and `REMOTE_APP_PASSWORD` in Secret
  `sentropic-postgres` and cannot start without them.

Do this, in this order, per tier — preprod first, then prod. Do not compress the
steps and do not merge the pull request before step 3 is done on preprod.

1. **Dump.** Take a fresh backup of every database and confirm the objects are
   in the bucket:
   ```sh
   make k8s-pgbackup-now KUBECONFIG=<tier-kubeconfig> \
     K8S_NAMESPACE=<ns> ENV=test-pg-shared-preflight
   ```
   Then list `s3://$S3_BUCKET/<db>/<ts>.sql.gz` for `app`, `pages` and `remote`.
   A tier that has not run the Job yet has only `app`; that is expected here and
   is the dump to rely on if a later step goes wrong.
2. **Secret keys.** Add `PAGES_APP_PASSWORD`, `PAGES_REHEARSAL_PASSWORD` and
   `REMOTE_APP_PASSWORD` to the `sentropic-postgres` Secret of the tier's
   namespace. `make k8s-bundle-secret` is frozen after T3 (it exits 1 on
   purpose), so do NOT regenerate the Secret with it: regenerate and you lose
   `POSTGRES_PASSWORD` and lock yourself out of the bootstrap superuser. Merge
   the three keys into the live object instead, which leaves every existing key
   byte-for-byte intact:
   ```sh
   # KUBECONFIG and K8S_NAMESPACE as for the other commands in this file.
   # Read the live keys back as a client-side env file, add the three new ones,
   # and re-apply the whole set: existing keys are re-sent unchanged.
   umask 077
   env=$(mktemp) && trap 'rm -f "$env"' EXIT
   kubectl -n "$K8S_NAMESPACE" get secret sentropic-postgres -o json \
     | jq -r '.data | to_entries[] | "\(.key)=\(.value | @base64d)"' > "$env"
   printf 'PAGES_APP_PASSWORD=%s\n'       "$(openssl rand -base64 32)" >> "$env"
   printf 'PAGES_REHEARSAL_PASSWORD=%s\n' "$(openssl rand -base64 32)" >> "$env"
   printf 'REMOTE_APP_PASSWORD=%s\n'      "$(openssl rand -base64 32)" >> "$env"
   kubectl -n "$K8S_NAMESPACE" create secret generic sentropic-postgres \
     --from-env-file="$env" \
     --dry-run=client -o yaml | kubectl apply -f -
   ```
   Then confirm the four keys are present and nothing else disappeared:
   ```sh
   kubectl -n "$K8S_NAMESPACE" get secret sentropic-postgres \
     -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}' | sort
   ```
   The Job reads the three keys by name; no value belongs in git. A missing key
   fails the Job at start-up, which is the intended behaviour — a role is never
   left passwordless.
3. **Resize the live claim to 5Gi and verify.** Sections 0 to 2 below, ending
   only when
   `kubectl -n <ns> get pvc data-postgres-0 -o jsonpath='{.status.capacity.storage}'`
   prints `5Gi`. This is the step that must be complete on preprod before the
   pull request is merged.
4. **Only then merge or apply the overlay.** On preprod the merge triggers CD;
   on prod the conductor applies the overlay manually, and never from the merge.
5. **Verify the Job and the next backup.** Wait for `job/postgres-app-dbs-v1` to
   complete, read its log, then run a backup and confirm that `app`, `pages` and
   `remote` all have an object stamped at the same timestamp.

A tier whose step 3 is not done must not receive the overlay: the `StatefulSet`
apply fails and stalls the rest of that tier's CD.

## The claim template

The tenant Postgres `StatefulSet` publishes one volume claim template `data`
(`deploy/k8s/base/20-postgres.yaml`), re-stamped per tier and pinned to the live
OVH class `block-standard` in
`deploy/k8s/overlays/{preprod,prod}/patch-postgres-storageclass.yaml`.

Both tiers move from a 1Gi request to 5Gi. 5Gi is WAL headroom, not data: each
database stays under 100 MB for a year, and `max_wal_size` alone is 1 GB.

`volumeClaimTemplates` is immutable on a live `StatefulSet`, and a strategic
merge patch has no merge key for it, so the overlay's list REPLACES the live
list. The apply is rejected unless every value in that list already matches the
live object, storage request included. The order below is therefore mandatory:
resize the claim first, apply the overlay second. Applying the overlay first
fails the whole `StatefulSet` update with `updates to statefulset spec ... are
forbidden`, which stalls the rest of that tier's CD.

This runbook changes a live cluster. It is operator-executed; the branch that
introduced 5Gi deploys nothing.

## 0. Measure before you assume

```sh
kubectl -n <ns> get sts postgres \
  -o jsonpath='{.spec.volumeClaimTemplates[0].spec.resources.requests.storage}{"\n"}'
kubectl -n <ns> get pvc data-postgres-0 \
  -o jsonpath='{.status.capacity.storage}{" "}{.spec.resources.requests.storage}{"\n"}'
kubectl get storageclass block-standard \
  -o jsonpath='{.allowVolumeExpansion}{"\n"}'
```

`<ns>` is `sentropic-preprod` for preprod and `sentropic` for prod.

- Both storage values already `5Gi` and `allowVolumeExpansion: true`: the live
  claim was recreated larger at some point. Skip to section 3.
- Both storage values `1Gi`: continue with section 1.
- Template `5Gi` but claim capacity `1Gi`: the template drifted ahead of the
  claim. Continue with section 1 and do not apply the overlay until it is done.

`allowVolumeExpansion` printed above is read from the cluster, not from this
repository: the class is cluster-owned and this branch cannot pin its value.

## 1. Path A — expand in place (preferred, only when permitted)

```sh
# allowed only if section 0 printed allowVolumeExpansion: true
kubectl -n <ns> patch pvc data-postgres-0 --type=merge \
  -p '{"spec":{"resources":{"requests":{"storage":"5Gi"}}}}'
kubectl -n <ns> get pvc data-postgres-0 \
  -o jsonpath='{.status.capacity.storage}{"\n"}'   # wait for 5Gi
```

The CSI driver may defer the filesystem resize until the pod restarts. A
`pod has unbound immediate PersistentVolumeClaims` or a filesystem-resize
condition in `kubectl -n <ns> describe pvc data-postgres-0` means the resize is
still pending: delete the pod (`kubectl -n <ns> delete pod postgres-0`) so the
claim binds again, then re-read the capacity. Expect one short Postgres outage;
nothing else in the namespace depends on the volume, but every workload that
holds a connection will reconnect.

`allowVolumeExpansion: false` is a hard refusal, not a warning: the patch above
is rejected by the API server. Use path B.

## 2. Path B — documented recreate (only when in-place expansion is refused)

This destroys the volume. A dump taken after the resize decision is the
prerequisite, not an optional step.

1. Take a dump and confirm the object exists in the bucket:
   `make k8s-pgbackup-now ENV=test-pg-shared` (preprod/prod kubeconfig as
   usual), then list `s3://$S3_BUCKET/<db>/<ts>.sql.gz` for every database.
2. Note the live class and access modes from section 0.
3. Scale the workload down and delete the claim together with the template:
   - point both overlay patches at the SAME `storageClassName` the cluster
     prints, and at `5Gi`;
   - `kubectl -n <ns> scale sts postgres --replicas=0`;
   - `kubectl -n <ns> delete pvc data-postgres-0` (the `StatefulSet` stays;
     deleting the `StatefulSet` is not needed and would orphan the
     `Service`/`ConfigMap` wiring beyond the volume);
   - `kubectl apply -k deploy/k8s/overlays/<tier>` — an in-place
     `volumeClaimTemplates` change that still fails means the template never
     converged; with the claim deleted, `kubectl apply` recreates it at 5Gi;
   - restore every database from step 1.
4. Verify with section 3.

The explicit `delete pvc` is what makes the data loss auditable instead of
accidental: it is the one destructive command in this runbook, and it runs
after the dump in step 1, never before.

## 3. Apply the overlay, preprod before prod

Run **after** the claim reports 5Gi:

```sh
kubectl diff -k deploy/k8s/overlays/preprod   # volumeClaimTemplates must be absent
kubectl apply -k deploy/k8s/overlays/preprod
```

Then, for prod, repeat sections 0 to 3 in `sentropic`. The two tiers are
measured and resized independently: preprod is the dress rehearsal for the
procedure, not a prerequisite for prod's capacity.

A `volumeClaimTemplates` entry still present in `kubectl diff` output means the
live claim has not converged. Do not apply; re-read section 0.

## 4. Rollback

There is no rollback to 1Gi: Kubernetes does not shrink a bound claim. If the
overlay must be reverted for another reason, revert the storage request to the
live claim's capacity — `kubectl` prints the rejection otherwise — and leave the
volume at 5Gi. The extra capacity is inert and costs the block storage delta.

## Related

- `deploy/k8s/base/45-postgres-app-dbs-job.yaml` — the `pages`,
  `pages_rehearsal` and `remote` databases that make the 5Gi headroom necessary.
- `deploy/k8s/README.md` — Secret keys the Job and the backup read.
