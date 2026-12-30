# Pages preprod database

PostgreSQL for the canonical comments module on the Pages v0 server (CP-ACCEL, hazard H1).
Preprod only. In prod, Pages is `pages-static`, with no database environment variable.

Measured state on 09/12 (read-only `kubectl` read of `deploy/pages` and its Secret
reference, in `sentropic-preprod`): `deploy/pages` reads `DATABASE_URL` and
`PAGES_SESSION_DATABASE_URL` from Secret `pages-pg-rehearsal`, which points to
`postgres.sentropic-preprod.svc:5432`, database `pages_rehearsal`: the shared StatefulSet
`postgres`, managed by the sentropic bootstrap Job. Owner, credential names and rotation
for the shared instance: unknown in this repo. `Secret/pages-pg-rehearsal` does not appear
in the repo manifests under `apps/pages/deploy` (checked 09/12); the live reference is not reproduced there.

## Objects (namespace `sentropic-preprod`)

In use by Pages preprod:

- `Secret/pages-pg-rehearsal`: `DATABASE_URL` and `PAGES_SESSION_DATABASE_URL`
  (consumed by `deploy/pages`, measured 09/12).
- `StatefulSet/postgres` (shared): reached as `postgres.sentropic-preprod.svc:5432`,
  database `pages_rehearsal`. Managed by the sentropic bootstrap Job.
  Owner: unknown. Image, PVC and storage class of the shared instance: unknown
  in this repo, not restated here.

Not referenced by Pages preprod (measured 09/12):

- `StatefulSet/pages-postgres` still exists, but no `deploy/pages` variable
  references it. Removal eligibility of `pages-postgres`: unknown.

Repo manifest references to `pages-postgres` (report only, manifests
unchanged by this document):

- `apps/pages/deploy/k8s/db/preprod/statefulset.yaml:4` names the
  StatefulSet `pages-postgres`; `statefulset.yaml:28` has a `secretRef` to
  `pages-postgres-auth`.
- `apps/pages/deploy/k8s/db/preprod/service.yaml:4` names the Service
  `pages-postgres`.
- `apps/pages/deploy/k8s/db/preprod/network-policy.yaml:4` names the
  NetworkPolicy `pages-postgres-from-pages`.
- `apps/pages/deploy/k8s/overlays/preprod/egress.yaml:35` allows egress to
  the `app.kubernetes.io/name: pages-postgres` selector, alongside the
  shared `postgres` selector at `egress.yaml:36-39`, on port 5432 at
  `egress.yaml:40-42`. The comment at `egress.yaml:31` says to drop
  `pages-postgres` when it is retired after the cutover.

## Credentials

The previous documentation named the per-Pages secrets `pages-postgres-auth` and `pages-db`, and the
`.env` names `PAGES_PREPROD_DB_USER`, `PAGES_PREPROD_DB_PASSWORD`, `PAGES_PREPROD_DB_NAME` and
`PAGES_PREPROD_DB_ROTATED_AT`. Their association with the surviving StatefulSet `pages-postgres` is
unverified. Pages preprod instead reads `pages-pg-rehearsal` (measured 09/12), pointing at
`pages_rehearsal` on the shared instance. Credential values, the exact role name inside
`pages-pg-rehearsal`, and the rotation procedure and responsibility for the shared instance are
unknown in this repo. Never print or log credential values.

Recovery procedure: unknown.

## Migrations applied by a release

A release applies the files listed in `server/v1/migrations/deploy.ts` before the server starts. The
server applies none of them, because its role creates nothing. The files up to `0009` are older than this step.

- The Job `pages-migration` runs after `remote-migration` and before the server is replaced. It has the
  image, resources, account and network label of that Job, one attempt and five minutes.
- Both files run with the login of the server (Secret `pages-db`, key `DATABASE_URL`). Today it is
  `pages_migration`, the owner of the tables. `install.sql` refuses any other role. One transaction applies the files that the ledger
  does not have, then gives `pages_runtime` its rights on their tables. A second run changes nothing.
- `check.sql` makes the changes that the server makes, and keeps none.
- `0011_public_checks.sql` adds the version that visitors see to `public_pages`, and `public_checks`, one line for each version checked.
  A page opened before it has no version yet: the server checks its present one in the minutes that follow, then shows it.
- Before the server moves to `pages_runtime`, this Job needs its own Secret with the login of the owner.
- A failure stops the release, and the former server stays in place. Read the log of the Job, correct the
  cause, then delete the Job and the ConfigMap `apps-release-restore`.
- A file only adds, so that the former server also works on the new database. To add one, list it in
  `deploy.ts`, grant its tables to `pages_runtime` and complete `check.sql`.

## Runtime grant contract (comments self-heal)

On a complete database, a comments open creates nothing: the role
`pages_runtime`, without `CREATE`, is enough. The rest of this section is about
a database where something is missing.

The `DATABASE_URL` role is the role that heals. A comments open executes the
ledger bootstrap when there is no ledger, journals `pages_app`
`0002_receipts.sql` and `0003_comments_layout.sql`, then applies the
cluster-mesh comment assets and becomes the owner of every table and index it
creates in `cluster_mesh`.

To heal, the runtime role must hold all of:

- `CREATE` on the database (for `CREATE SCHEMA IF NOT EXISTS pages_app` at
  `apps/pages/server/v1/migrations/0001_ledger.sql:2`, and for
  `cluster_mesh` / `cluster_mesh_outbox` at
  `apps/pages/server/v1/migrations/0003_comments_layout.sql:3-4`);
- `CREATE` and `USAGE` on schema `pages_app` (for `pages_app.schema_migrations`
  at `apps/pages/server/v1/migrations/0001_ledger.sql:3` and
  `pages_app.migration_receipts` at
  `apps/pages/server/v1/migrations/0002_receipts.sql:2`);
- `SELECT` and `INSERT`, each granted and checked separately, on
  `pages_app.schema_migrations` and `pages_app.migration_receipts`
  (`apps/pages/server/v1/migrations/runner.ts:28`,
  `apps/pages/server/v1/migrations/host-history.ts:15,22`);
- `CREATE` and `USAGE` on schemas `cluster_mesh` and `cluster_mesh_outbox`
  (`apps/pages/server/v1/migrations/0003_comments_layout.sql:3-4`, layout at
  `apps/pages/server/comments/migrate.ts:9-13`).

Preprod: Pages connects to database `pages_rehearsal` on the shared
StatefulSet `postgres` through `Secret/pages-pg-rehearsal`. Whether the
`DATABASE_URL` role in that Secret owns `pages_rehearsal` is unknown in this
repo, so the contract must be verified before an image swap, connected as
the `DATABASE_URL` role:

```sql
SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
 WHERE nspname IN ('pages_app','cluster_mesh','cluster_mesh_outbox');
SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS database_create;
SELECT v.nspname AS schema,
  CASE WHEN n.oid IS NULL THEN 'ABSENT'
       WHEN has_schema_privilege(current_user, n.oid, 'CREATE') THEN 'ok' ELSE 'denied' END AS create_check,
  CASE WHEN n.oid IS NULL THEN 'ABSENT'
       WHEN has_schema_privilege(current_user, n.oid, 'USAGE') THEN 'ok' ELSE 'denied' END AS usage_check
 FROM (VALUES ('pages_app'), ('cluster_mesh'), ('cluster_mesh_outbox')) AS v(nspname)
 LEFT JOIN pg_namespace n ON n.nspname = v.nspname ORDER BY 1;
SELECT e.relname AS table,
  CASE WHEN c.oid IS NULL THEN 'ABSENT'
       WHEN has_table_privilege(current_user, c.oid, 'SELECT') THEN 'ok' ELSE 'denied' END AS select_check,
  CASE WHEN c.oid IS NULL THEN 'ABSENT'
       WHEN has_table_privilege(current_user, c.oid, 'INSERT') THEN 'ok' ELSE 'denied' END AS insert_check
 FROM (VALUES ('schema_migrations'), ('migration_receipts')) AS e(relname)
 LEFT JOIN pg_namespace n ON n.nspname = 'pages_app'
 LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = e.relname ORDER BY 1;
SELECT schemaname, tablename, tableowner FROM pg_tables
 WHERE schemaname IN ('cluster_mesh','cluster_mesh_outbox')
   AND tableowner <> current_user;
```

This verification applies only to a database where the Pages migrations
have already run. Verifying an unhealed database is out of scope. Every
expected object must exist and every check must return `true` or `ok`:
no ownership alternative. One call per privilege, because a combined
string passes when either privilege is granted. OID resolution through
`pg_namespace` and `pg_class` reports absence as `ABSENT` (no error);
`ABSENT` and `denied` never pass: run the Pages migrations, then re-verify.
The `pg_tables` query must return no rows, so every table in
`cluster_mesh` and `cluster_mesh_outbox` is owned by the runtime role.
Without `CREATE` the first open fails with `42501`, rolls back atomically
(no partial state) and every comments route answers 503
`comments_unavailable` with the SQLSTATE as the logged and response `cause`;
non-comments traffic is unaffected.

Notes for operators:

- `0001_ledger.sql` is an unjournaled bootstrap, so the ledger deliberately has
  no `0001` row; a missing `0001` row in a ledger audit is not corruption.
- Read-only instances (`PAGES_ARTIFACTS=readonly` or `off`) never heal: they
  serve from a pre-healed database and answer 503 on an unhealed one. Never
  point a read-only instance at a database that must stay untouched.
- Do not run a `pages_app` migration job concurrently with the image swap: it
  contends on the same advisory-lock key, and objects created by the heal are
  owned by the runtime role (record the owner at swap time).

## Backups

Backup policy and ownership for `pages_rehearsal` on the shared instance:
unknown. Backup policy and ownership for a production database: unknown.
Prod Pages (`pages-static`) has no database environment variable.
