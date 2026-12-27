# Remote tenant database

One private PostgreSQL per tier, in the tier namespace, database `remote`. The
manifests here implement the database part of
[`../../requests/sentropic-remote.md`](../../requests/sentropic-remote.md) and
the deploy contract in [`../../README.md`](../../README.md).

| Object | Name | Shape |
| --- | --- | --- |
| StatefulSet | `remote-postgres` | 1 replica, `postgres:17-alpine` by digest, PVC `data-remote-postgres-0` 5Gi RWO on the default class |
| Service | `remote-postgres` | ClusterIP, 5432, reachable in the namespace only |
| CronJob | `remote-pgbackup` | daily 02:30 UTC; the `dump` initContainer runs `pg_dump -Fc` on `postgres:17-alpine`, the server's own major version, proves the archive reads back whole and records its size, its sha256 and the per-table row counts — all of them in the dump's own exported snapshot; the `backup` container is the pinned toolbox, uploads `remote-<UTC stamp>-<job pod>.dump` plus its `.manifest`, and keeps the 14 newest dumps; a run is a single pod, and a finished one is deleted with its Job an hour later |

The pod carries `app.kubernetes.io/component: postgres`, which is what the
platform `postgres-ingress` NetworkPolicy selects: TCP 5432 in from pods labelled
`app.kubernetes.io/name: remote`, `app.kubernetes.io/name: remote-migration` and
`app.kubernetes.io/component: pgbackup` in the same namespace, and from no other
peer. The backup pod carries the `pgbackup` component label for exactly that
reason.

That pod splits its two credentials. The `dump` initContainer runs the server
image itself (`postgres:17-alpine`, same digest as the StatefulSet) and is the
only container holding `remote-postgres-auth`; the `backup` container is the
pinned toolbox (`ghcr.io/rhanka/base/toolbox:1`, by digest), holds the
`remote-pgbackup` S3 keys and never opens a database connection. The dump thus
comes from the server's own major version — the platform rule for backups, since
a `pg_dump` of a newer major is not guaranteed to restore into this server — and
no other step of this document restores with a client of another major: step f
restores inside the server pod.

Provisioned by the platform, never by this render: the namespaces and their
ResourceQuota/LimitRange, the default StorageClass, the ingress policy, the
ServiceAccounts, and the Secret `remote-pgbackup` (`S3_ACCESS_KEY`,
`S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_PREFIX`). Secret
names and keys only appear in this document; no value is ever written here or in
any manifest.

Render check, from the repository root:
`kubectl kustomize packages/remote/deploy/k8s/db/overlays/preprod` (and `prod`).

## Quota fit

The namespace ResourceQuota is `requests.cpu 500m`, `requests.memory 1Gi`,
`limits.cpu 2`, `limits.memory 2Gi`, `count/pods 6`. The four workloads this tier
runs are declared here, and the application pair is declared in
[`../base/`](../base/). One of those quotas counts differently from the others:
`count/pods` charges every pod in the namespace, `Succeeded` and `Failed`
included, for as long as the pod exists, while `requests.*` and `limits.*` are
charged to running pods only. So the table has to carry both numbers:

| Workload | Running pods | Retained pods | Pods at one instant | requests CPU | requests memory | limits CPU | limits memory |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `remote-postgres` StatefulSet | 1 | 0 | 1 | 50m | 192Mi | 500m | 512Mi |
| `remote-pgbackup` Job pod (its two containers never run together, so the pod is the larger of them; `ttlSecondsAfterFinished: 3600`, one successful and one failed Job at most) | 1 | 2 | 3 | 50m | 128Mi | 500m | 512Mi |
| `remote` Deployment (`Recreate`, so a rollout has no surge pod) | 1 | 0 | 1 | 100m | 128Mi | 500m | 256Mi |
| `remote-migration` Job (`ttlSecondsAfterFinished: 86400`, in [`../base/migration-job.yaml`](../base/migration-job.yaml), not this render) | 1 | 1 | 1 | 50m | 64Mi | 250m | 128Mi |
| **worst case** | **4** | **3** | **6** | **250m** | **512Mi** | **1750m** | **1408Mi** |
| ResourceQuota | | | 6 | 500m | 1Gi | 2 | 2Gi |
| headroom | | | **0** | 250m | 512Mi | 250m | 640Mi |

A pod is either running or finished, never both, so each workload contributes the
larger of its two pod columns to the instant count — `1 + 3 + 1 + 1 = 6` — and
that total is exactly the ceiling: no surge pod would be admitted, which is why
the application Deployment is `Recreate` and why every retention knob below
exists. The resource columns stay the four-pod peak, because a finished pod is
charged to nothing but `count/pods`.

- `remote-pgbackup` accounts for three pods: the run in flight, plus one finished
  success and one finished failure, which is what `successfulJobsHistoryLimit: 1`
  and `failedJobsHistoryLimit: 1` allow. A failed run is a single pod
  (`backoffLimit: 0`): it alerts, it does not retry, and
  `ttlSecondsAfterFinished: 3600` deletes it with its Job an hour later.
- `remote-migration` is not declared here, and its retention is not ours to
  change: that Job keeps `ttlSecondsAfterFinished: 86400`, so one finished
  migration pod lives for a day. A rerun deletes the finished Job first
  ([`../README.md`](../README.md)), so two migration pods never coexist and it is
  counted once, running or retained.
- A manual backup (step e) takes the same `ttlSecondsAfterFinished` and
  `backoffLimit` from the CronJob's job template, and step e deletes it instead of
  waiting for the TTL, so it adds one pod to the count until then.
- The one-shot `pgbackup-s3pull` pod of step f is the only other pod that runs in
  this namespace. Step e deletes the manual Job before step f, which frees its
  pod, so the pull starts from `1 + 1 + 1 + 1 = 4`.

Two backup pods can also run at once — the manual Job of step e overlapping the
scheduled one, which `concurrencyPolicy: Forbid` does not cover. Their requests
fit (300m of 500m CPU, 640Mi of 1Gi memory) and, as long as no `remote-migration`
pod is running, so do their limits: `500m + 500m + 500m + 500m` is 2000m of the 2
CPU limit, exactly the quota, and 1792Mi of the 2Gi memory limit. A migration pod
in flight at that instant makes the CPU limit `2250m` of 2, and the second backup
pod then waits for it to finish. That, not the retention accounting, is why the
manual proof belongs outside the 02:30 UTC window; the retention logic of both
runs is safe when they do overlap.

## Secrets

| Secret | Keys | Owner |
| --- | --- | --- |
| `remote-postgres-auth` | `POSTGRES_USER`, `POSTGRES_PASSWORD` | operator, step a |
| `remote-db-app` | `REMOTE_DB_URL` | operator, step d |
| `remote-db-migration` | `REMOTE_DB_MIGRATION_URL` | operator, step d |
| `remote-audit` | `REMOTE_AUDIT_DB_URL`; the platform inventory also lists `REMOTE_AUDIT_APPEND_URL` and `REMOTE_AUDIT_APPEND_CREDENTIAL`, unused while `REMOTE_AUDIT_BACKEND=postgres` | operator, step d |
| `remote-pgbackup` | `S3_*` | platform, already in place |

Everything below is written for preprod. For prod, change `NS`, `ENVFILE` and the
overlay path; nothing else.

## a. Credentials for the server and the three LOGIN roles

Work outside the repository, in a private directory, and never echo a value. The
`hex` alphabet needs no shell quoting and no percent-encoding inside a DSN.

```sh
DIR=$HOME/.remote-db && mkdir -p "$DIR" && chmod 700 "$DIR" && umask 077
NS=sentropic-apps-remote-preprod
ENVFILE=$DIR/remote-preprod.env
gen() { openssl rand -hex 32; }   # or: node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex")+"\n")'
{
  printf 'POSTGRES_USER=remote_admin\n'
  printf 'POSTGRES_PASSWORD=%s\n' "$(gen)"
  printf 'REMOTE_MIGRATION_PASSWORD=%s\n' "$(gen)"
  printf 'REMOTE_APP_PASSWORD=%s\n' "$(gen)"
  printf 'REMOTE_AUDIT_WRITER_PASSWORD=%s\n' "$(gen)"
} > "$ENVFILE"
```

`POSTGRES_USER` names the server superuser: `initdb` creates it on the first boot
of the volume, and the backup CronJob dumps with it. Changing this Secret later
does not create a new role — rotate that superuser's password instead (step g).

Create the Secret from a derived file, so no value ever reaches `argv`:

```sh
grep -E '^(POSTGRES_USER|POSTGRES_PASSWORD)=' "$ENVFILE" > "$DIR/remote-postgres-auth.env"
kubectl -n "$NS" create secret generic remote-postgres-auth \
  --from-env-file="$DIR/remote-postgres-auth.env" --dry-run=client -o yaml \
  | kubectl -n "$NS" apply -f -
```

## b. Apply the tier render

```sh
kubectl apply -k packages/remote/deploy/k8s/db/overlays/preprod
kubectl -n "$NS" rollout status statefulset/remote-postgres --timeout=600s
# Step c connects to the database `remote`, not to the server: wait for the
# readiness that proves the database exists.
kubectl -n "$NS" wait --for=condition=Ready pod/remote-postgres-0 --timeout=600s
kubectl -n "$NS" get statefulset,pod,pvc,service,cronjob
```

Startup and readiness first run `pg_isready` over TCP to exclude the temporary
socket-only server during initialization. Then they run `SELECT 1` in `remote`
over the Unix socket using the image's local trust authentication, as in step c.
Neither probe uses the startup password. Liveness checks TCP only so a missing
database does not trigger a restart. The migration Job verifies the tier DSNs.

## c. Bootstrap the roles

Before the first `remote-migration` Job. The three passwords arrive on STDIN as
psql variables — never in `argv`, never in a pod spec. Load the values into shell
variables first (plain assignment, no `export`, so they stay out of the
environment of every other process):

```sh
. "$ENVFILE"
{
  printf '\\set remote_migration_password %s\n' "$REMOTE_MIGRATION_PASSWORD"
  printf '\\set remote_app_password %s\n' "$REMOTE_APP_PASSWORD"
  printf '\\set remote_audit_writer_password %s\n' "$REMOTE_AUDIT_WRITER_PASSWORD"
  cat packages/remote/deploy/k8s/db/base/bootstrap-roles.sql
} | kubectl -n "$NS" exec -i remote-postgres-0 -- \
      sh -ec 'psql -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1'
```

What the file guarantees, in one transaction and proven before it commits: the
`NOLOGIN` owners `remote_owner` and `audit_owner`; the `LOGIN` roles
`remote_migration`, `remote_app` and `remote_audit_writer`; `remote_migration` as
inheriting, non-admin member of both owner roles; on database `remote`, `CONNECT`
for the three `LOGIN` roles and `CREATE` for `remote_migration`, after revoking
the default `PUBLIC` grant that would otherwise hand every role `TEMP`. The
verification then raises on any drift, in both directions: no `SUPERUSER`,
`CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS` on any of the five roles;
the membership set exactly `remote_migration` in the two owner roles, no other
member in either, and the other three members of nothing; the database
privileges exactly `CONNECT` for the three and `CONNECT`+`CREATE` for the
migration, `TEMP` for nobody, and no `PUBLIC` grant left. Object grants the
migration makes later are not touched by it. An unset or short password stops
the run before any role is touched, and a replay rotates the three passwords
while leaving everything else unchanged.

## d. DSN Secrets

One file per Secret, `--from-env-file`, no value in `argv`:

```sh
printf 'REMOTE_DB_URL=postgresql://remote_app:%s@remote-postgres.%s.svc:5432/remote\n' \
  "$REMOTE_APP_PASSWORD" "$NS" > "$DIR/remote-db-app.env"
printf 'REMOTE_DB_MIGRATION_URL=postgresql://remote_migration:%s@remote-postgres.%s.svc:5432/remote\n' \
  "$REMOTE_MIGRATION_PASSWORD" "$NS" > "$DIR/remote-db-migration.env"
printf 'REMOTE_AUDIT_DB_URL=postgresql://remote_audit_writer:%s@remote-postgres.%s.svc:5432/remote\n' \
  "$REMOTE_AUDIT_WRITER_PASSWORD" "$NS" > "$DIR/remote-audit.env"
for name in remote-db-app remote-db-migration remote-audit; do
  kubectl -n "$NS" create secret generic "$name" \
    --from-env-file="$DIR/$name.env" --dry-run=client -o yaml \
    | kubectl -n "$NS" apply -f -
done
```

Traffic stays inside the namespace: the NetworkPolicy admits those pods, and no
Ingress, LoadBalancer or NodePort fronts the Service. `remote-audit` is the
INSERT-only writer's DSN — the application DSN is not a substitute, and
`remote-db-migration` is projected by the migration Job only.

## e. First backup, and proof of the objects

First complete `remote-migration` (step 5 of the [deployment guide](../../README.md)).
The backup requires tables in the migrated schemas. For the restore proof in
step f, complete step 6 and record at least one application audit event **before**
taking this backup. An empty `audit.events` in the snapshot fails the proof.

```sh
JOB="remote-pgbackup-manual-$(date -u +%Y%m%dt%H%M%Sz)"
kubectl -n "$NS" create job --from=cronjob/remote-pgbackup "$JOB"
kubectl -n "$NS" wait --for=condition=complete "job/$JOB" --timeout=900s
kubectl -n "$NS" logs "job/$JOB" -c dump --tail=20
kubectl -n "$NS" logs "job/$JOB" --tail=50
# The finished Job holds its pod until its TTL expires an hour later, and step f
# adds a one-shot pod of its own: free the room once the logs are read.
kubectl -n "$NS" delete job "$JOB"
```

Every run writes one `remote-<UTC YYYYMMDDTHHMMSSZ>-<job pod name>.dump` and its
`<key>.manifest`. The stamp comes first and has a fixed width, so sorting the keys
as strings sorts them in time; the pod name after it keeps two runs of the same
second apart, which a second-resolution stamp alone does not —
`concurrencyPolicy: Forbid` covers the scheduled runs only, never a Job created by
hand.

The run fails closed at each step:

- the `dump` container exits non-zero on an empty archive, then reads the whole
  archive back with `pg_restore -f /dev/null` — every data block, not just the
  table of contents — before handing the file over;
- it records the byte size, the sha256 and a manifest of the exact `count(*)` of
  every table of the three Remote schemas and the five Pages schemas, and those counts come from the
  dump's own snapshot: a `psql` session runs `BEGIN ISOLATION LEVEL REPEATABLE
  READ` and exports its snapshot with `pg_export_snapshot()`, `pg_dump
  --snapshot=` pins the archive to that snapshot, and the count query then runs
  in the same session and the same transaction. The manifest and the archive
  describe the same rows even while `audit.events` is being appended to, so the
  restore test of step f can demand equality; the uploader refuses a file whose
  size or hash differs from the recorded ones;
- the uploader lists the family once, fails on a listing error or an empty
  listing, and requires the key it just uploaded — at the recorded size — to
  appear in that parsed listing before it deletes anything;
- it deletes only keys older than the 14 newest, then re-reads the family and
  asserts that 14 or fewer dumps remain and that the new key is one of them;
- a delete that finds its key already gone — the other run pruned it first — is
  logged as already pruned and does not fail the run, because gone is the state
  the run wanted. Any other object-store error still fails it, and the count and
  presence assertions above are the backstop either way.

Two runs at once are safe without a lock: each one cuts its list from a single
listing and deletes only keys strictly older than its own newest 14, so at least
14 keys newer than anything it deletes survive, and no key younger than its
cutoff is ever a candidate; when both pick the same oldest key, the second delete
finds it gone and the previous bullet covers it. One race is left and it is not a
data risk: a run that listed before the other uploaded can see 15 keys in its
final listing and fail that count assertion — nothing younger than its cutoff was
deleted, and the next schedule trims the extra key. Keep the manual proof out of
the 02:30 UTC window, for that reason and for the one given in
[Quota fit](#quota-fit).

Verify the objects with any S3 client. The Secret's key names map to what `s5cmd`
reads exactly as the CronJob maps them, and no value ever reaches a command line.
All six bindings are needed, not just the four credentials: the two path keys
select the bucket and the prefix, so a shell holding only the keys cannot address
the family at all. With the six bindings of the `remote-pgbackup` Secret loaded in
the shell as `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`, `S3_ENDPOINT`,
`S3_BUCKET` and `S3_PREFIX`:

| `remote-pgbackup` key | used as |
| --- | --- |
| `S3_ACCESS_KEY` | `AWS_ACCESS_KEY_ID` |
| `S3_SECRET_KEY` | `AWS_SECRET_ACCESS_KEY` |
| `S3_REGION` | `AWS_REGION` |
| `S3_ENDPOINT` | `--endpoint-url` |
| `S3_BUCKET` | `s3://$S3_BUCKET/` |
| `S3_PREFIX` | the key prefix joined to `remote-*` |

```sh
export AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY"
export AWS_SECRET_ACCESS_KEY="$S3_SECRET_KEY"
export AWS_REGION="$S3_REGION"
s5cmd --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/${S3_PREFIX}remote-*"
```

Every dump line has its `.manifest` line beside it, and the `backup` container's
log names the size and the sha256 it verified before pruning anything. Nothing
outside that family under the prefix is ever read, written or deleted. The block
deletes the manual Job once its logs are read: keeping it would sit in
`count/pods` for the hour its TTL allows, and step f needs that room for its own
one-shot pod. If the Job's history matters more than the room, skip that delete and
remove the Job after step f instead.

The policy attached to the restricted key is the platform's, and no static review
can prove it accepts what this Job asks of it: the family listing
`s3 ls "s3://$S3_BUCKET/${S3_PREFIX}remote-*"`, the single-object listing
`s3 ls "s3://$S3_BUCKET/${S3_PREFIX}<key>"` that supplies the size when the family
listing carries none, and `rm` of an older key. Qualifying those three live with
that key is part of the preprod activation checklist: the operator runs them on
the first apply, instead of leaving a scheduled run at 02:30 UTC to discover a
policy that refuses one. Run both listing forms by hand — the second with a real
key taken from the first — then the manual backup above:

```sh
s5cmd --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/${S3_PREFIX}remote-*"
s5cmd --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/${S3_PREFIX}<key>"
```

A policy that refuses either listing turns the first run red rather than stopping
retention quietly: the `backup` container fails on a listing error, on an empty
listing and on a delete that fails for any reason but a key already gone.

## f. Restore test, per tier, before the platform receipt

`pg_restore` runs inside `remote-postgres-0`, the server pod: it is the server's
own major version (17), so the restore proves what the platform rule asks — that
this server reads the archive. Never restore with the toolbox client of another
major: a newer `pg_restore` reading the dump says nothing about a v17 server.

The receipt asks for two things, and they are proved differently:

- **the rows**: the dump's own `<key>.manifest` holds the exact `count(*)` of
  every table of the three Remote schemas and the five Pages schemas, taken in the snapshot the archive
  was made from (`pg_export_snapshot()` and `pg_dump --snapshot=`, step e), so the
  manifest and the dump describe the same rows. The restore recomputes the same
  list and the two must be identical — every table, `audit.events` included, with
  no allowance for growth: the reference is the archive, never a live database
  that kept appending while the backup ran;
- **owners and ACLs**: `pg_dump --schema-only` of the source and of the restored
  database must match, and so must a `\dp`-style listing of schema and relation
  owners and ACLs. A restore that silently lost ownership or grants fails here
  instead of at the first query the application runs.

Everything happens in a throwaway database `remote_restore_check`, and the shell
drops it on exit whether the test passed, failed or stopped halfway. Run it right
after step e, so the dump is the database you are serving.

```sh
set -euo pipefail        # any failing step: the trap cleans up and the shell exits non-zero
mkdir -p "$DIR/restore" && chmod 700 "$DIR/restore"
# `latest` is the newest dump key listed by step e, for example this one:
latest=remote-20261216T023001Z-remote-pgbackup-29317565-h8x2v.dump
scratch=remote_restore_check
TOOLBOX=ghcr.io/rhanka/base/toolbox:1@sha256:513547c7ac89b681363da6859d6ea2eb04878dbe5e73ad19a28c5e8bee5e3a69

cleanup() {
  kubectl -n "$NS" exec remote-postgres-0 -- \
      sh -ec 'dropdb -U "$POSTGRES_USER" --if-exists "$1"' _ "$scratch" \
    || echo "restore test: could not drop $scratch, drop it by hand" >&2
}
trap cleanup EXIT
```

Fetch the dump and its manifest. Without a local `s5cmd`, stream each object out
of a one-shot toolbox pod of the pinned digest: only stdout is the object, the
lifecycle messages go to stderr, the bindings come from the `remote-pgbackup`
Secret mapped to the AWS names `s5cmd` reads — all six of them, the bucket and the
prefix included, so the object path comes from the Secret and never from the shell
running this — and the pod carries the `restricted` profile its namespace
enforces:

```sh
s3cat() {
  kubectl -n "$NS" run pgbackup-s3pull --quiet --rm -i --restart=Never \
    --image="$TOOLBOX" \
    --overrides="$(cat <<JSON
{"spec":{"automountServiceAccountToken":false,"containers":[{"name":"pgbackup-s3pull","image":"$TOOLBOX",
  "resources":{"requests":{"cpu":"50m","memory":"64Mi"},"limits":{"cpu":"250m","memory":"128Mi"}},
  "command":["sh","-c","s5cmd --endpoint-url \"\$S3_ENDPOINT\" cat \"s3://\$S3_BUCKET/\${S3_PREFIX}$1\""],
  "env":[{"name":"AWS_ACCESS_KEY_ID","valueFrom":{"secretKeyRef":{"name":"remote-pgbackup","key":"S3_ACCESS_KEY"}}},
         {"name":"AWS_SECRET_ACCESS_KEY","valueFrom":{"secretKeyRef":{"name":"remote-pgbackup","key":"S3_SECRET_KEY"}}},
         {"name":"AWS_REGION","valueFrom":{"secretKeyRef":{"name":"remote-pgbackup","key":"S3_REGION"}}},
         {"name":"S3_ENDPOINT","valueFrom":{"secretKeyRef":{"name":"remote-pgbackup","key":"S3_ENDPOINT"}}},
         {"name":"S3_BUCKET","valueFrom":{"secretKeyRef":{"name":"remote-pgbackup","key":"S3_BUCKET"}}},
         {"name":"S3_PREFIX","valueFrom":{"secretKeyRef":{"name":"remote-pgbackup","key":"S3_PREFIX"}}}],
  "securityContext":{"runAsNonRoot":true,"runAsUser":65534,"seccompProfile":{"type":"RuntimeDefault"},
    "allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}}]}}
JSON
)"
}
s3cat "$latest.manifest" > "$DIR/restore/latest.manifest"
s3cat "$latest" > "$DIR/restore/latest.dump"
```

Restore that same dump into the scratch database of the same instance, in one
transaction, then compare the per-table counts against the manifest. The query is
the one the `dump` container ran, so the two lists are comparable line by line.
The manifest's leading `# bytes`, `# sha256` and `# snapshot` lines are dropped
before the comparison — the last one names the snapshot the counts were taken on,
which the restore cannot reproduce and does not need to — leaving table lines
only:

```sh
kubectl -n "$NS" exec -i remote-postgres-0 -- sh -ec '
  dropdb -U "$POSTGRES_USER" --if-exists "$1"
  createdb -U "$POSTGRES_USER" --template=template0 "$1"
  pg_restore -U "$POSTGRES_USER" -d "$1" --single-transaction --exit-on-error
' _ "$scratch" < "$DIR/restore/latest.dump"

cat > "$DIR/restore/counts.sql" <<'SQL'
select format('%I.%I|%s', n.nspname, c.relname,
              ((xpath('/table/row/c/text()', query_to_xml(
                  format('select count(*) as c from %I.%I', n.nspname, c.relname),
                  false, false, '')))[1])::text)
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'r'
   and n.nspname in ('remote', 'audit', 'cm_identity', 'artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox')
 order by n.nspname, c.relname;
SQL
grep -v '^#' "$DIR/restore/latest.manifest" | sort > "$DIR/restore/expected.txt"
kubectl -n "$NS" exec -i remote-postgres-0 -- \
    sh -ec 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -tA -f -' _ "$scratch" \
  < "$DIR/restore/counts.sql" | sort > "$DIR/restore/restored.txt"
for counts in "$DIR/restore/expected.txt" "$DIR/restore/restored.txt"; do
  test -s "$counts" && awk '!/[|][0-9]+$/ { exit 1 }' "$counts" \
    || { echo "missing or invalid table count in $counts" >&2; exit 1; }
done
diff -u "$DIR/restore/expected.txt" "$DIR/restore/restored.txt"
# The audit trail is the point of the tier: an empty one is not a restore.
kubectl -n "$NS" exec remote-postgres-0 -- \
  sh -ec 'test "$(psql -U "$POSTGRES_USER" -d "$1" -tAc "select count(*) from audit.events")" -gt 0' \
  _ "$scratch"
```

Then the owners and the ACLs: the plain dumps must be identical, and so must the
`\dp`-style listing. PostgreSQL 17.6 and later wrap a plain dump in
`\restrict`/`\unrestrict` with a per-run token, so those two lines are dropped
before the comparison — they are noise, not an ownership difference:

```sh
cat > "$DIR/restore/acl.sql" <<'SQL'
-- pg_dump omits explicit owner-default ACLs. Compare effective grants.
select format('schema|%s|%s|%s', n.nspname, pg_get_userbyid(n.nspowner), coalesce(n.nspacl, acldefault('n', n.nspowner)))
  from pg_namespace n
 where n.nspname in ('remote', 'audit', 'cm_identity', 'artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox')
union all
select format('relation|%s.%s|%s|%s', n.nspname, c.relname, pg_get_userbyid(c.relowner),
              coalesce(c.relacl, acldefault((case when c.relkind = 'S' then 's' else 'r' end)::"char", c.relowner)))
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p', 'S', 'v', 'm')
   and n.nspname in ('remote', 'audit', 'cm_identity', 'artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox')
 order by 1;
SQL
for db in remote "$scratch"; do
  kubectl -n "$NS" exec remote-postgres-0 -- \
    sh -ec 'pg_dump -U "$POSTGRES_USER" --schema-only -d "$1"' _ "$db" \
    > "$DIR/restore/$db.schema.sql"
  sed -e '/^\\restrict /d' -e '/^\\unrestrict /d' \
    "$DIR/restore/$db.schema.sql" > "$DIR/restore/$db.schema.norm.sql"
  kubectl -n "$NS" exec -i remote-postgres-0 -- \
    sh -ec 'psql -U "$POSTGRES_USER" -d "$1" -tA -f -' _ "$db" \
    < "$DIR/restore/acl.sql" > "$DIR/restore/$db.acl.txt"
done
diff -u "$DIR/restore/remote.schema.norm.sql" "$DIR/restore/$scratch.schema.norm.sql"
diff -u "$DIR/restore/remote.acl.txt" "$DIR/restore/$scratch.acl.txt"
echo "restore test: rows, owners and ACLs of $scratch match $latest"
rm -f "$DIR/restore/latest.dump"
```

Both `diff`s empty, the counts identical table by table, and `audit.events`
non-empty are the restore evidence the receipt asks for. The dump carries
ownership and ACLs: restoring it into a fresh cluster needs step c first (the
roles), then `pg_restore`.

## g. Rotation cycle

The three role passwords, the superuser password and the S3 key rotate together,
and the cycle must complete before 2027-03-16.

1. Regenerate the four values in `$ENVFILE` (step a), overwriting the file.
2. Rerun step c: it rotates the three passwords and verifies every invariant in
   the same transaction. Nothing else changes.
3. Rewrite the three DSN Secrets (step d), then restart the application
   Deployment so the new DSN files are projected and read at startup. Open
   sessions keep working on the old password until they close; a new connection
   needs the new one.
4. Between backup runs, rotate the superuser password over the local socket
   using the values loaded in step c. Keep `POSTGRES_USER` unchanged.

   ```sh
   {
     printf '\\set new_password %s\n' "$POSTGRES_PASSWORD"
     echo "ALTER ROLE CURRENT_USER PASSWORD :'new_password';"
   } | kubectl -n "$NS" exec -i remote-postgres-0 -- \
         sh -ec 'psql -Xw -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1'
   ```

   On success, immediately repeat the Secret creation block in step a to refresh
   `remote-postgres-auth` before the next backup pod starts. The probes continue
   to work without a StatefulSet restart.
5. Rotate the S3 key with the platform team; `remote-pgbackup` is theirs. Prove
   the new key with a manual backup (step e) before the old one is revoked.

## h. Rollback

- Re-apply the previous render (earlier image digest or earlier commit of
  `base/`) and wait for `rollout status`. Nothing here is stateful beyond the
  claim.
- `kubectl delete -k packages/remote/deploy/k8s/db/overlays/preprod` removes the
  CronJob, the Service and the StatefulSet. The claim `data-remote-postgres-0`
  survives on purpose: it is the tier's data.
- Deleting that claim destroys the tier database. That needs the owner's GO, a
  verified dump (step e) and a proved restore (step f). Never delete it to
  "start clean".
- To rebuild a lost tier: apply the render, run step c with the same values,
  `pg_restore` the newest dump into `remote`, then run the application migration
  Job. A failed application migration is governed by
  [`../../ROLLBACK-r4.md`](../../ROLLBACK-r4.md), not by this document.
  For a tier that serves Games, also follow [Restore Games](#restore-games).

## TODO

- Replace `postgres:17-alpine` with the hardened server image once it exists
  (owner decision of 16/12: the pinned official image now). The digest bump is a
  reviewed change with a proved restore, and it must keep the UID/GID 70 layout,
  the `PGDATA` subdirectory, `pg_isready` and `psql` — startup and readiness run
  both, the second one to assert that database `remote` exists.

## Games roles and migration

After the joint Pages and Remote rollout is qualified, run Remote's migration and
wait for it to finish. Run the Games roles bootstrap as the tier database
superuser, then run the Games migration Job as `games_migration` and wait for it
before rolling out Games. Keep the two migration Jobs sequential. Use one
Games process per tier with the joint Deployment's `Recreate` strategy.

Store independent random hex passwords in the tier's operator `.env` under
`GAMES_MIGRATION_PASSWORD` and `GAMES_RUNTIME_PASSWORD`. From this directory, in
the database operator's session, feed them on stdin with command tracing off.

```sh
{
  printf "\\set games_migration_password '%s'\n" "$GAMES_MIGRATION_PASSWORD"
  printf "\\set games_runtime_password '%s'\n" "$GAMES_RUNTIME_PASSWORD"
  cat games/games-roles.sql
} | kubectl -n "$NS" exec -i remote-postgres-0 -- \
  sh -ec 'psql -X -q -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1'
```

The script checks both directions of schema access before committing. Read back
the migration role's effective privileges after bootstrap and after rotation.

```sql
SELECT nspname, has_schema_privilege('games_migration', oid, 'USAGE') AS can_use,
       has_schema_privilege('games_migration', oid, 'CREATE') AS can_create
  FROM pg_namespace
 WHERE nspname IN ('games', 'remote', 'audit', 'cm_identity', 'artifacts',
                   'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox');
```

Both columns must be true for `games` and false for the other listed schemas.
Mount the migration password through `PGPASSFILE`, use the repo layout with the
canonical feedbacks SQL asset, and invoke `sh games/migrate.sh` in the Job.
Set `PGHOST`, `PGDATABASE=remote`, and `PGUSER=games_migration`. Build the pod's
`GAMES_DATABASE_URL` with the runtime role. To rotate, run the same bootstrap
with fresh passwords, update both credentials, then roll the Games process.

## Restore Games

The joint overlays start Remote and Pages in separate containers. The Games
restore procedure cannot be used as written with the 384Mi `remote` container.
Games alone can use 256 MiB of RSS, and running it alongside Remote can exceed
the limit and restart both functions in that container. Use this procedure
only on a tier with Games settings and a memory limit already qualified for
running Games alongside Remote.

1. Block traffic at the Games ingress. Apply the tier overlay with
   `JOINT_FUNCTIONS=remote` on the `remote` container. For a manually managed
   rollout, use the equivalent commands with the tier namespace selected:

   ```sh
   kubectl -n "$tier_namespace" set env deployment/remote --containers=remote JOINT_FUNCTIONS=remote
   kubectl -n "$tier_namespace" rollout status deployment/remote --timeout=180s
   ```

   The joint Deployment uses `Recreate`. This rolls Pages and Remote as well,
   so use the tier's maintenance window. Confirm the previous pod terminated
   before replacing data. Use the current tier erasure-mark bucket, including
   marks written after the backup. Rollout status waits for both containers.
   If Pages is unready while Remote serves, use the joint rollout diagnostics
   before continuing the restore. [Joint rollout runbook](../joint/README.md)
2. On a fresh database cluster, provision the Games roles before restoring the
   dump so PostgreSQL can restore ownership and grants. The roles bootstrap also
   creates `games`. When the dump contains that schema, use a clean restore that
   recreates it from the archive after the roles exist. Run the Games migration
   after restoring to ensure the current schema and grants are installed.
3. After the last restore step, rotate the Games database epoch as
   `games_migration` in the restored `remote` database:

   ```sql
   UPDATE games.restore_epoch SET nonce = gen_random_uuid() WHERE singleton;
   ```

   Require one updated row. The worker checks the epoch before admitting
   database-backed requests. It also checks PostgreSQL startup time and
   the relation files of the restored account and feedback tables. Stop Games
   for in-place row replacement throughout the operation, including restores
   that leave the PostgreSQL process and table files in place and swaps to a
   cloned database made using `CREATE DATABASE ... TEMPLATE`.
4. Apply the tier overlay with `JOINT_FUNCTIONS=remote,games` on the `remote`
   container with the ingress still blocked. For a manually managed rollout,
   set the same value before waiting and port-forwarding to the Games listener:

   ```sh
   kubectl -n "$tier_namespace" set env deployment/remote --containers=remote JOINT_FUNCTIONS=remote,games
   kubectl -n "$tier_namespace" rollout status deployment/remote --timeout=180s
   kubectl -n "$tier_namespace" port-forward deployment/remote 18082:8082
   ```

   Use the configured port if it differs from 8082. From a second terminal,
   probe `http://127.0.0.1:18082/readyz` until it returns 200. It returns 503
   during erasure replay. End the port-forward after verifying that a test
   erasure or withdrawal made after the backup is still absent and a new rating
   write succeeds. Restore the ingress only for a tier cleared to serve traffic.

Keep marks through every restore horizon, including retained offsite backups
and point-in-time recovery. Games does not expire marks.

## Games is not ready for public traffic

- Verify durable revocation of all Games sessions for the subject on erasure,
  including other devices and sessions created before age declaration. Verify
  that central issuer account disablement revokes existing Games sessions too.
  Test both across worker restarts and replicas before enabling public ingress.
- Configure per-client limits for anonymous sign-in, callback and public reads
  at the trusted ingress. Derive the client key from the trusted connection or
  proxy chain, and verify spoofed forwarding headers and direct access to the
  Games listener cannot bypass the limits.
- Set a retention horizon tied to every restorable backup, including offsite
  and point-in-time recovery, or compact marks while preserving all required
  erasures. Measure full replay in preprod at the maximum admitted mark count
  and verify that blocked account operations, including erasure, recover within
  the agreed time. Record the time from replay start to `/readyz` returning
  200 using the timestamped Games logs and the private probe. Exercise the
  migration grants, epoch query, fence repair and per-table Games restore
  checks against real PostgreSQL during the drill.
