# Postgres volume expansion (immutable claim template)

## Preflight: the ordered checklist (read this first)

The branch that carries these manifests breaks a tier's CD if it is merged or
applied before the tier is prepared. A single `deploy-preprod` run applies
`overlays/preprod-a4`, which carries two things the live cluster is not prepared
for:

- the `postgres-app-dbs-v1` Job, which needs `PAGES_APP_PASSWORD`,
  `PAGES_REHEARSAL_PASSWORD` and `REMOTE_APP_PASSWORD` in Secret
  `sentropic-postgres` and cannot start without them.
- the per-consumer DSN Secrets of step 3 (`pages-pg-rehearsal`, `pages-pg-app`),
  which consuming deployments mount as `DATABASE_URL`. They are new objects, so
  nothing is rejected: the consuming deployments simply cannot connect until
  step 3 has run.

The storage request is **not** on that list, and that is deliberate: both
`patch-postgres-storageclass.yaml` files keep asserting `1Gi`, the value the live
`StatefulSet` was CREATED with, so the `volumeClaimTemplates` half of the apply is
always a no-op. The live claim `pvc/data-postgres-0` is expanded in place to 5Gi
by this runbook, and **the live claim may therefore be larger than the template —
that is expected and correct.** Raising the number in either patch is what stalls
CD: `volumeClaimTemplates` is immutable, so every `kubectl apply -k` would fail
with `updates to statefulset spec ... are forbidden` until the `StatefulSet` is
deleted and recreated with `--cascade=orphan` (section 3).

Do this, in this order, per tier — preprod first, then prod. Do not compress the
steps and do not merge the pull request before step 3 is done on preprod.

1. **Dump.** Take a fresh backup of every database and confirm the objects are
   in the bucket. Until the new CronJob is applied the tier still writes the
   legacy single-object layout `pg/<ts>.sql.gz`; after it, one object per
   database at `s3://$S3_BUCKET/<db>/<ts>.sql.gz` with a single shared timestamp:
   ```sh
   make k8s-pgbackup-now KUBECONFIG=<tier-kubeconfig> \
     K8S_NAMESPACE=<ns> ENV=test-pg-shared-preflight
   ```
   Then list the bucket: `pg/<ts>.sql.gz` before the apply, or `app/<ts>.sql.gz`
   (plus `pages/` and `remote/` once the Job has run) after it. A tier that has
   not run the Job yet has only `app`; that is expected here and is the dump to
   rely on if a later step goes wrong.
2. **Secret keys.** Add `PAGES_APP_PASSWORD`, `PAGES_REHEARSAL_PASSWORD` and
   `REMOTE_APP_PASSWORD` to the `sentropic-postgres` Secret of the tier's
   namespace. `make k8s-bundle-secret` is frozen after T3 (it exits 1 on
   purpose), so do NOT regenerate the Secret with it: regenerate and you lose
   `POSTGRES_PASSWORD` and lock yourself out of the bootstrap superuser. Merge
   the three keys into the live object instead, which leaves every existing key
   byte-for-byte intact:
   ```sh
   set -euo pipefail
   # No default kubeconfig: point at the tier you mean to change.
   KUBECONFIG=${KUBECONFIG:?set KUBECONFIG to the tier kubeconfig}
   K8S_NAMESPACE=${K8S_NAMESPACE:?set K8S_NAMESPACE to sentropic-preprod or sentropic}
   export KUBECONFIG

   # Read the live keys back, refuse to continue if the bootstrap superuser
   # password is not among them, and add only the keys that are missing, so a
   # rerun never duplicates a key and never rotates a password by accident.
   umask 077
   env=$(mktemp) && trap 'rm -f "$env"' EXIT
   kubectl -n "$K8S_NAMESPACE" get secret sentropic-postgres -o json \
     | jq -r '.data | to_entries[] | "\(.key)=\(.value | @base64d)"' > "$env"
   grep -q '^POSTGRES_PASSWORD=..' "$env" \
     || { echo 'refusing: POSTGRES_PASSWORD missing or empty in the live Secret' >&2; exit 1; }
   # URL-safe by construction: hex has no `%`, `/`, `+`, `=` or `@`, so the value
   # drops into the DSN of step 3 unchanged. Step 3 still percent-encodes, for a
   # pre-existing base64 password this runbook did not generate.
   for key in PAGES_APP_PASSWORD PAGES_REHEARSAL_PASSWORD REMOTE_APP_PASSWORD; do
     grep -q "^${key}=.." "$env" || printf '%s=%s\n' "$key" "$(openssl rand -hex 24)" >> "$env"
   done
   kubectl -n "$K8S_NAMESPACE" create secret generic sentropic-postgres \
     --from-env-file="$env" \
     --dry-run=client -o yaml | kubectl apply -f -
   ```
   `set -euo pipefail` matters: without it a failing `kubectl get` or `jq`
   leaves `$env` truncated and the `apply` then overwrites the Secret without
   `POSTGRES_PASSWORD`, which breaks `pgbackup` and any Postgres restart.
   Then confirm the four keys are present and nothing else disappeared:
   ```sh
   kubectl -n "$K8S_NAMESPACE" get secret sentropic-postgres \
     -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}' | sort
   ```
   The Job reads the three keys by name; no value belongs in git. A missing key
   fails the Job at start-up, which is the intended behaviour — a role is never
   left passwordless.
3. **Application-database DSNs.** After the Secret merge (before step 4, and
   remembering that `pages_app` does not exist yet at that point) mint ONE Secret
   per consuming application, each holding a full DSN under the key
   `DATABASE_URL`. The role names only become REAL when the Job of step 5 runs:
   the DSNs are minted early because the consuming deployments are wired to them,
   and the passwords MUST be the same values already merged into
   `sentropic-postgres` in step 2.

   # sslmode: no TLS between pods, and the platform bounce via Traefik gets
   # encrypted at the edge.
   ```sh
   set -euo pipefail
   KUBECONFIG=${KUBECONFIG:?set KUBECONFIG to the tier kubeconfig}
   K8S_NAMESPACE=${K8S_NAMESPACE:?set K8S_NAMESPACE to sentropic-preprod or sentropic}
   export KUBECONFIG

   # The DSN for one consumer: minted from the value already in
   # sentropic-postgres, never typed by hand and never regenerated here.
   mint() {   # mint <secret-name> <database> <role> <password-key>
     local name=$1 db=$2 role=$3 key=$4 pw pw_enc
     pw=$(kubectl -n "$K8S_NAMESPACE" get secret sentropic-postgres \
            -o jsonpath="{.data.${key}}" | base64 -d)
     [ -n "$pw" ] || { echo "refusing: ${key} missing or empty in sentropic-postgres" >&2; return 1; }
     # Percent-encode the password before it enters the URI: base64 emits `/`,
     # `+` and `=`, and a bare `/` ends the userinfo and starts the path, so the
     # DSN parsed a truncated password and rejected the consumer.
     pw_enc=$(printf '%s' "$pw" | jq -sRr @uri)
     # No trailing newline in the value: the Secret would carry it verbatim and
     # the database name would be `pages\n` for every client that does not trim.
     # create secret generic is idempotent through --dry-run | apply, and the
     # DSN never goes to stdout, to a file, or to the shell history.
     kubectl -n "$K8S_NAMESPACE" create secret generic "$name" \
       --from-file=DATABASE_URL=<(printf 'postgres://%s:%s@postgres.%s.svc:5432/%s' \
         "$role" "$pw_enc" "$K8S_NAMESPACE" "$db") \
       --dry-run=client -o yaml | kubectl apply -f -
     # Prove the key exists without printing its value.
     test -n "$(kubectl -n "$K8S_NAMESPACE" get secret "$name" -o jsonpath='{.data.DATABASE_URL}')" \
       && echo "$name: DATABASE_URL present"
   }

   mint pages-pg-rehearsal pages_rehearsal pages_rehearsal PAGES_REHEARSAL_PASSWORD
   mint pages-pg-app       pages           pages_app       PAGES_APP_PASSWORD
   ```
   Both DSNs point at the shared tenant instance
   (`postgres.<ns>.svc:5432`), NOT at a `sentropic-postgres`-named host: consumers
   never reference `sentropic-postgres`, which stays server-side bootstrap only.

   **`remote-pg-app` is deliberately NOT minted.** Remote needs the role split
   from its host design first — a non-owner runtime role, a migration role, a
   separate audit owner and a writer — and its DSN must never be the owner
   role's for good. Until that split lands, `remote` has an owner role
   (`remote_app`) and no consumer DSN.

   **Rotation happens in ONE window, in one place.** The operator updates the
   value in `sentropic-postgres`, re-runs the role password step (the
   `postgres-app-dbs` Job, or `ALTER ROLE` by hand on the running instance), and
   updates the consumer Secret `DATABASE_URL` in the same window: between the two
   halves, the consumer authenticates with the old value and fails once the role
   has the new one. The documented copy of each password lives in the sentropic
   `.env`, referenced by name only — never in git, never in this runbook.
4. **Resize the live claim to 5Gi and verify.** Sections 0 to 2 below, ending
   only when
   `kubectl -n <ns> get pvc data-postgres-0 -o jsonpath='{.status.capacity.storage}'`
   prints `5Gi`. This is the step that must be complete on preprod before the
   pull request is merged. Nothing in the repository changes: the claim grows, the
   immutable template keeps saying `1Gi`.
5. **Only then merge or apply the overlay.** On preprod the merge triggers CD
   (`make k8s-deploy-preprod`, which applies `overlays/preprod-a4`); on prod the
   conductor applies `overlays/prod-a4` manually through `make k8s-deploy`, and
   never from the merge.
6. **Verify the Job and the next backup.** Wait for `job/postgres-app-dbs-v1` to
   complete, read its log, then run a backup and confirm that `app`, `pages` and
   `remote` all have an object stamped at the same timestamp.

A tier whose step 4 is not done must not receive the overlay: nothing in the
`StatefulSet` will be rejected, but the tier would then run with a 1Gi claim and
the application databases of step 6 have no WAL headroom.

## The claim template

The tenant Postgres `StatefulSet` publishes one volume claim template `data`
(`deploy/k8s/base/20-postgres.yaml`), re-stamped per tier and pinned to the live
OVH class `block-standard` in
`deploy/k8s/overlays/{preprod,prod}/patch-postgres-storageclass.yaml`.

The template asserts a **1Gi** request, and both overlays keep it at 1Gi. The
capacity move to 5Gi happens on the CLAIM, in place, never in the manifest: 5Gi
is WAL headroom, not data (each database stays under 100 MB for a year, and
`max_wal_size` alone is 1 GB), and `volumeClaimTemplates` is immutable on a live
`StatefulSet`, so a template change is not something an `apply` can express.

A strategic merge patch has no merge key for `volumeClaimTemplates`, so the
overlay's list replaces the live one. Keeping it at `1Gi` is what makes it
converge against the live object and stay a no-op forever after, whatever the
claim has grown to. The two values legitimately diverge: **the live claim is
larger than the template, and that is the intended end state.**

Changing the template anyway — the one thing that would need it is a new
`storageClassName` — requires deleting the `StatefulSet` while orphaning its pod
and claim, so nothing is destroyed:

```sh
kubectl -n <ns> delete sts postgres --cascade=orphan
kubectl apply -k deploy/k8s/overlays/<tier>-a4
```

`--cascade=orphan` leaves `pod/postgres-0` and `pvc/data-postgres-0` in place;
the recreated `StatefulSet` adopts them. Without `--cascade=orphan` the pod and
the claim are garbage-collected, which is data loss.

This runbook changes a live cluster. It is operator-executed; the branch that
introduced this procedure deploys nothing.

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

- Template `1Gi`, claim capacity `5Gi`, `allowVolumeExpansion: true`: **the
  expected state** once the expansion is done. Skip to section 3; nothing else
  to do, and the template must stay at 1Gi.
- Template `1Gi`, claim capacity `1Gi`: continue with section 1.
- Template already `5Gi`: someone edited a patch. Revert the patch to `1Gi`
  before applying anything; a `5Gi` template only converges after the
  `--cascade=orphan` delete above, and this runbook does not need that.
- Claim capacity larger than 5Gi: still fine, and still not a template change.
  Leave it; the extra capacity is inert.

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

1. Take a dump and confirm the object exists in the bucket. The target requires
   `KUBECONFIG` and defaults `K8S_NAMESPACE` to `sentropic`, so name both on the
   command or the dump lands on the wrong tier (`ENV` stays the last argument,
   same as the preflight step 1 above):
   ```sh
   make k8s-pgbackup-now KUBECONFIG=<tier-kubeconfig> \
     K8S_NAMESPACE=<ns> ENV=test-pg-shared-preflight
   ```
   Then list the bucket: `pg/<ts>.sql.gz` on a tier still carrying the legacy
   CronJob, `s3://$S3_BUCKET/<db>/<ts>.sql.gz` for every database on a tier that
   already has the per-database one. `pages_rehearsal` is never backed up:
   rebuild it from `pages` after the restore, or accept it empty.
2. Note the live class and access modes from section 0.
3. Scale the workload down and delete the claim:
   - check that both overlay patches still print the SAME `storageClassName` the
     cluster prints; the storage request stays `1Gi` in both, and is not part of
     this procedure;
   - `kubectl -n <ns> scale sts postgres --replicas=0`;
   - `kubectl -n <ns> delete pvc data-postgres-0` (the `StatefulSet` stays;
     deleting the `StatefulSet` is not needed and would orphan the
     `Service`/`ConfigMap` wiring beyond the volume);
   - `kubectl apply -k deploy/k8s/overlays/<tier>-a4` — this only re-creates the
     objects already in the overlay; it does not create the claim, which is why
     the pod is scaled back up next;
   - `kubectl -n <ns> scale sts postgres --replicas=1`: the recreated pod binds a
     NEW claim from the template, at `1Gi`;
   - expand that fresh claim in place with section 1 (Path A), then restore every
     database from step 1. The exact restore commands are below.
4. Verify with section 3.

The explicit `delete pvc` is what makes the data loss auditable instead of
accidental: it is the one destructive command in this runbook, and it runs
after the dump in step 1, never before.

### Restoring after Path B (per database, ownership caveat)

Restoring is not symmetric between databases, and the difference is ownership,
not layout:

- `make k8s-pgbackup-restore` restores into the isolated restore namespace and
  drops/recreates the database it targets. It defaults to `app`, and accepts
  `PG_BACKUP_KEY=<db>/<ts>.sql.gz` for `app`, `pages` and `remote`. Use it to
  validate a dump, never as an in-place restore of the live instance.
- The dumps are taken with `pg_dump --no-owner --no-privileges`, so restoring a
  `pages` or `remote` object INTO `app` makes `app` (the restoring role) own
  every restored table. That is the caveat: a Path B restore must target each
  database with its OWN owner role, or the ACLs this branch installs are silently
  bypassed and `pages_app`/`remote_app` lose their tables to `app`.

Per database, into the live instance after Path B, with the role that owns the
database doing the load:

The `postgres` container runs without a `runAsUser`, so `kubectl exec` lands as
`root`, and libpq then defaults to the OS user: every `psql` here names its role
explicitly with `-U`, or it fails with `FATAL: role "root" does not exist`. The
bootstrap superuser comes from `POSTGRES_USER` in the `postgres` ConfigMap
(`app`) and is read from the pod's environment (`sh -c` inherits it), never from
a literal.

```sh
# <ns>, <db> in {app, pages, remote}; <role> is app, pages_app, remote_app;
# <role-key> is that role's key in sentropic-postgres (below).
pg=(kubectl -n <ns> exec -i sts/postgres -c postgres --)
ts=<ts>                                  # the stamp listed in step 1 (YYYYMMDDTHHMMSSZ)
key=<db>/$ts.sql.gz                      # the object the backup Job wrote for <db>
secret=sentropic-pgbackup                # holds S3_BUCKET and S3_ENDPOINT, never the keys

# 0. Download the dump on the OPERATOR side and verify it BEFORE step 1 drops
#    or creates anything. The postgres:17-alpine image ships no /s5cmd and the
#    pod's envFrom carries no bucket credential, so an in-pod download cannot
#    work - and when it failed, psql read an empty stdin and restored an empty
#    database with exit 0. The operator's read-only reader credential lives in
#    the protected .env (the SENTROPIC_BACKUP_READER_S3_* variables, mode 0600):
#    load it first, and never print the values.
set -euo pipefail
umask 077
dump=$(mktemp) && trap 'rm -f "$dump"' EXIT
bucket="$(kubectl -n <ns> get secret "$secret" -o jsonpath='{.data.S3_BUCKET}' | base64 -d)"
endpoint="$(kubectl -n <ns> get secret "$secret" -o jsonpath='{.data.S3_ENDPOINT}' | base64 -d)"
export AWS_ACCESS_KEY_ID="${SENTROPIC_BACKUP_READER_S3_ACCESS_KEY:?set by the protected .env}"
export AWS_SECRET_ACCESS_KEY="${SENTROPIC_BACKUP_READER_S3_SECRET_KEY:?set by the protected .env}"
export AWS_REGION=fr-par
s5cmd --retry-count 0 --endpoint-url "$endpoint" cp "s3://$bucket/$key" "$dump"
# Fail loudly on an empty or missing object, before anything is destroyed.
test -s "$dump" || { echo "refusing: s3://$bucket/$key is empty or was not downloaded" >&2; exit 1; }

# 1. DROP + CREATE as the bootstrap superuser, which is the only role that may.
#    Only now, with a verified dump in the temp file, is the old database gone.
"${pg[@]}" sh -ec 'psql -U "$POSTGRES_USER" -d postgres \
  -c "DROP DATABASE IF EXISTS \"$1\"" \
  -c "CREATE DATABASE \"$1\" OWNER \"$2\""' psql <db> <role>
"${pg[@]}" sh -ec 'psql -U "$POSTGRES_USER" -d postgres -tAc "SELECT 1"' psql >/dev/null   # fail early

# 2. Load as <role>, over loopback with that role's own password: the restored
#    objects must be owned by <role>, not by the superuser that runs the exec.
#    The password travels over the exec's stdin as its own first line - never as
#    an argument (visible in the process list) and never printed - and the rest
#    of that same stdin is the gunzipped dump from the operator's temp file, so
#    `psql -f -` reads nothing but the dump. pipefail makes a failed load fail
#    the block instead of restoring an empty database with exit 0.
{
  kubectl -n <ns> get secret sentropic-postgres \
    -o jsonpath="{.data.<role-key>}" | base64 -d
  echo
  gunzip -c "$dump"
} | "${pg[@]}" sh -c '
    IFS= read -r PGPASSWORD; export PGPASSWORD
    psql -h 127.0.0.1 -U "$1" -v ON_ERROR_STOP=1 --single-transaction -d "$2" -f -
  ' psql <role> <db>

# 3. Post-load assertion: a restored database must hold tables. Run it for every
#    <db>; the PVC is not considered restored until each count is non-zero.
tables=$({
  kubectl -n <ns> get secret sentropic-postgres \
    -o jsonpath="{.data.<role-key>}" | base64 -d
  echo
  printf '%s\n' "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')"
} | "${pg[@]}" sh -c '
    IFS= read -r PGPASSWORD; export PGPASSWORD
    IFS= read -r SQL
    psql -h 127.0.0.1 -U "$1" -d "$2" -tAc "$SQL"
  ' psql <role> <db>)
[ "$tables" -gt 0 ] || { echo "refusing: <db> restored with 0 tables" >&2; exit 1; }
echo "<db>: $tables tables restored"
```

`<role-key>` is the Secret key holding `<role>`'s password: `POSTGRES_PASSWORD`
for `app`, `PAGES_APP_PASSWORD` for `pages_app`, `REMOTE_APP_PASSWORD` for
`remote_app`. The `psql` after each `sh -ec` script is its `$0`, so `$1` is the
role and `$2` the database; the same `$0` in the `sh -c` above does the same. It
is a placeholder, not a command.

The password travels over the exec's stdin, so it is neither in an argument
(visible in the process list) nor in the shell history. The dump is written only
to the operator's umask-077 temp file, which the trap removes on exit, and is
streamed to the pod through the exec's stdin: no dump is ever written to the
live pod's filesystem. After the three loads - each proven non-empty by its
table count - re-apply the ACLs by re-running the Job's SQL (the
`REVOKE ALL … FROM PUBLIC` / `GRANT CONNECT … TO <owner>` block of
`deploy/k8s/base/45-postgres-app-dbs-job.yaml`), which is idempotent.

## 3. Apply the overlay, preprod before prod

Run **after** the claim reports 5Gi. Both tiers deploy the A4 overlays
(`make k8s-deploy-preprod` applies `overlays/preprod-a4`; `make k8s-deploy`
applies `overlays/prod-a4`). Applying `overlays/preprod` or `overlays/prod`
directly is WRONG: those drop `components/a4-wiring`, `a4-runtime` and, for prod,
the `sentropic-t3-critical` priorityClassName, and preprod additionally rolls
back to the stale baseline digests — `api` and `auth-idp` then fail to start.

```sh
kubectl diff -k deploy/k8s/overlays/preprod-a4   # volumeClaimTemplates must be absent
kubectl apply -k deploy/k8s/overlays/preprod-a4
```

Then, for prod, repeat sections 0 to 3 with `overlays/prod-a4` in `sentropic`.
The two tiers are measured and resized independently: preprod is the dress
rehearsal for the procedure, not a prerequisite for prod's capacity.

A `volumeClaimTemplates` entry still present in `kubectl diff` output means the
live template differs from the patch. Do not apply: re-read section 0. The patch
asserts `1Gi` and `block-standard`, and a live template that says anything else
only converges after the `--cascade=orphan` delete described under "The claim
template".

## 4. Rollback

There is no rollback to 1Gi for the CLAIM: Kubernetes does not shrink a bound
claim, so leave the volume at 5Gi. The extra capacity is inert and costs the
block storage delta. The TEMPLATE needs no rollback at all: it was never raised,
which is the point of keeping it at 1Gi, and `kubectl apply -k` stays a no-op
whatever the claim's capacity is.

## Related

- `deploy/k8s/base/45-postgres-app-dbs-job.yaml` — the `pages`,
  `pages_rehearsal` and `remote` databases that make the 5Gi headroom necessary.
- `deploy/k8s/README.md` — Secret keys the Job and the backup read.
