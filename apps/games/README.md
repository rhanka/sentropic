# Games

The standalone image runs Node 26 directly with a 128 MiB V8 old-space cap. It
listens on `GAMES_PORT` (default 8082), reads its settings from `GAMES_*`, and
refuses any `JOINT_*` variable at startup. On SIGTERM or SIGINT it closes the
HTTP listener, waits for active requests and replay work, and closes PostgreSQL
and S3 clients. The shutdown deadline is 15 seconds.

`/healthz` reports liveness. `/readyz` requires the database, catalog and erasure
mark replay. Keep both probes private.

## Database and restore

- Provision the dedicated `games` database before running `db/games-roles.sql`
  as its operator. Pass independent role passwords as psql variables
  `games_migration_password` and `games_runtime_password` through stdin.
- Run `sh apps/games/db/migrate.sh` from the checkout layout with the canonical
  Cluster Mesh feedback SQL asset available. Set `PGDATABASE=games`,
  `PGUSER=games_migration`, and supply the migration credential with
  `PGPASSFILE`. Use a separate `games_runtime` DSN pointing to database `games`
  for `GAMES_DATABASE_URL`.
- Stop the standalone Games writer and keep ingress closed throughout a
  restore. Preserve account IDs and sequences, and use the Games erasure
  bucket with marks through every retained backup and point-in-time recovery
  horizon. Recreate the roles before restoring and apply migrations afterward.
- Rotate the database epoch after the last restore step as `games_migration`
  with `UPDATE games.restore_epoch SET nonce = gen_random_uuid() WHERE singleton`.
  Verify one row changed. After restart, confirm readiness stays at 503 until
  replay completes. Before opening ingress, verify that an erasure or
  withdrawal after the backup is still absent and that a new rating succeeds.

## Logout revocation port

The integration point is the policy passed to `createSiteLogin` in
`src/games/login.ts`. Wire the durable adapter there once auth-hono 0.19.8 is
published and its port contract is qualified. A logout write must persist
through session expiry and be visible to session reads across replicas and
restarts. A related subject revocation must cover erasure and issuer
disablement, including sessions opened before age was declared. Key the
records by issuer, audience and stable subject or site session ID as
appropriate. Reject sessions when the revocation or issuer status is unknown.
Current behavior uses the existing process-local logout and startup cutoff.
The branch changes neither sign-in policy nor account and age rules.

Before public traffic, agree on family and guardian policy and sign-in
requirements, deploy the isolated identities and traffic policies, and
measure full erasure mark replay against the agreed recovery objective.
