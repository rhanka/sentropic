# Remote tenant database

One private PostgreSQL per tier, in the tier namespace, database `remote`. The
manifests here implement the database part of
[`../../requests/sentropic-remote.md`](../../requests/sentropic-remote.md) and
the deploy contract in [`../../README.md`](../../README.md).

| Object | Name | Shape |
| --- | --- | --- |
| StatefulSet | `remote-postgres` | 1 replica, `postgres:17-alpine` by digest, PVC `data-remote-postgres-0` 5Gi RWO on the default class |
| Service | `remote-postgres` | ClusterIP, 5432, reachable in the namespace only |
| CronJob | `remote-pgbackup` | daily 02:30 UTC; the `dump` initContainer runs `pg_dump -Fc` on `postgres:17-alpine`, the server's own major version; the `backup` container is the pinned toolbox, uploads to S3 and keeps 14 dumps |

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
kubectl -n "$NS" get statefulset,pod,pvc,service,cronjob
```

Readiness is `pg_isready` on the database `remote`, so a Ready pod also means the
database exists. The first boot runs `initdb`; the startup probe keeps that long
write out of the liveness path.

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
inheriting, non-admin member of both owner roles; `CREATE` on database `remote`
for `remote_migration`. No superuser, no `CREATEROLE`, no other grant. An
unset or short password stops the run before any role is touched, and a replay
rotates the three passwords while leaving everything else unchanged.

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

## e. First backup, and proof of the object

```sh
JOB="remote-pgbackup-manual-$(date -u +%Y%m%dT%H%M%SZ)"
kubectl -n "$NS" create job --from=cronjob/remote-pgbackup "$JOB"
kubectl -n "$NS" wait --for=condition=complete "job/$JOB" --timeout=900s
kubectl -n "$NS" logs "job/$JOB" -c dump --tail=20
kubectl -n "$NS" logs "job/$JOB" --tail=50
```

The run fails closed: the `dump` container exits non-zero on an empty or
unreadable archive, and the upload then never starts; a missing object after the
upload, or a failed prune, fails the `backup` container. Verify the object with
any S3 client, using the bindings of the `remote-pgbackup` Secret (names only,
values never on a command line):

```sh
s5cmd --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/${S3_PREFIX}remote-*.dump"
```

Each schedule keeps the 14 newest `remote-*.dump` objects under the prefix and
deletes the older ones; nothing outside that family is ever considered. Delete
the manual Job afterwards unless it should stay in the history.

## f. Restore test, per tier, before the platform receipt

`pg_restore` runs inside `remote-postgres-0`, the server pod: it is the server's
own major version (17), so the restore proves what the platform rule asks — that
this server reads the archive. Never restore with the toolbox client of another
major: a newer `pg_restore` reading the dump says nothing about a v17 server.

Fetch the newest dump into `$DIR/restore/` (outside the repository, mode 700)
with the same S3 bindings:

```sh
mkdir -p "$DIR/restore" && chmod 700 "$DIR/restore"
# <latest> is the newest key listed by step e
s5cmd --endpoint-url "$S3_ENDPOINT" cp \
  "s3://$S3_BUCKET/${S3_PREFIX}<latest>.dump" "$DIR/restore/latest.dump"
```

Without a local `s5cmd`, stream the same object out of a one-shot toolbox pod of
the pinned digest. Only stdout is the archive; the lifecycle messages go to
stderr. The bindings come from the `remote-pgbackup` Secret, and the pod carries
the `restricted` profile its namespace enforces:

```sh
kubectl -n "$NS" run pgbackup-s3pull --rm -i --restart=Never \
  --image=ghcr.io/rhanka/base/toolbox:1@sha256:513547c7ac89b681363da6859d6ea2eb04878dbe5e73ad19a28c5e8bee5e3a69 \
  --overrides='{"spec":{"containers":[{"name":"pgbackup-s3pull",
    "image":"ghcr.io/rhanka/base/toolbox:1@sha256:513547c7ac89b681363da6859d6ea2eb04878dbe5e73ad19a28c5e8bee5e3a69",
    "command":["sh","-c","s5cmd --endpoint-url \"$S3_ENDPOINT\" cat \"s3://$S3_BUCKET/${S3_PREFIX}<latest>.dump\""],
    "envFrom":[{"secretRef":{"name":"remote-pgbackup"}}],
    "securityContext":{"runAsNonRoot":true,"runAsUser":65534,"seccompProfile":{"type":"RuntimeDefault"},
      "allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}}]}}' \
  > "$DIR/restore/latest.dump"
```

Then stream the file into the server pod on STDIN and restore it into a scratch
database of the same instance:

```sh
kubectl -n "$NS" exec -i remote-postgres-0 -- sh -ec \
  'createdb -U "$POSTGRES_USER" remote_restore_check \
   && pg_restore -U "$POSTGRES_USER" -d remote_restore_check --exit-on-error' \
  < "$DIR/restore/latest.dump"
```

Compare the object counts of the two databases, then drop the scratch one:

```sh
for db in remote remote_restore_check; do
  printf '%s: ' "$db"
  kubectl -n "$NS" exec -i remote-postgres-0 -- \
    sh -ec 'psql -U "$POSTGRES_USER" -d "$1" -tA -f -' _ "$db" <<'SQL'
select count(*) from pg_tables where schemaname in ('remote', 'audit');
SQL
done
kubectl -n "$NS" exec remote-postgres-0 -- sh -ec 'dropdb -U "$POSTGRES_USER" remote_restore_check'
rm -f "$DIR/restore/latest.dump"
```

Equal counts on both lines, with `audit.events` non-empty, are the restore
evidence the receipt asks for. The dump carries ownership and ACLs: restoring it
into a fresh cluster needs step c first (the roles), then `pg_restore`.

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
4. Rotate the superuser password with `alter role <POSTGRES_USER> with password …`
   fed on STDIN as in step c, then recreate `remote-postgres-auth` from the new
   derived file. The backup CronJob reads that Secret at each Job start, so its
   next run is already correct; the postgres pod keeps the credential it started
   with, which an existing volume does not use.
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

## TODO

- Replace `postgres:17-alpine` with the hardened server image once it exists
  (owner decision of 16/12: the pinned official image now). The digest bump is a
  reviewed change with a proved restore, and it must keep the UID/GID 70 layout,
  the `PGDATA` subdirectory and the `pg_isready` probes intact.
