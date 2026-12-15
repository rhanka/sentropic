# L0-S: Track / Control-DB Co-Location Inspection

**Verdict:** **UNVERIFIED** — Track task/claim tables, `StoredExecutionSessionV1`, and a durable workload `jti` revocation table do not participate in the same PostgreSQL primary or transaction boundary.

## Pair Verdicts
- **Track task/claim tables ↔ Execution session (`StoredExecutionSessionV1`):** **UNVERIFIED**.
  - `@sentropic/track` (`0.91.1`) is an external dependency (`api/package.json:100`) behind an unbound 503 read shell (`api/src/routes/namespaces/track.ts:25-32,98-99`; `api/src/app.ts:28,147-151`).
  - No Track task/claim tables or Track DB pool exist in-repo (`api/src/db/schema.ts:850-872,941-1029` only hold `track_owner_signatures` and app `todos`/`tasks`).
  - `StoredExecutionSessionV1` and `packages/cluster-mesh/src/execution/` do not exist yet; current mesh control tables live in `control.cluster_mesh_*` and `control.session_workspace_bindings` (`api/src/db/control-schema.ts:690-958`).
- **Track task/claim tables ↔ Credential revocation table:** **UNVERIFIED**.
  - Neither Track task/claim persistence nor a durable workload-credential `jti` revocation table exists in-repo.
- **Execution session (`StoredExecutionSessionV1`) ↔ Credential revocation table:** **UNVERIFIED**.
  - Neither `StoredExecutionSessionV1` nor the E7c2 `jti` table exists. Existing `control.cluster_mesh_*` and OAuth `public.revoked_tokens` / `public.oauth_dpop_proofs` (`api/src/db/schema.ts:396-416`) share one PostgreSQL primary (`api/src/db/client.ts:8,49,88-89`), whereas custody/invocation replay uses process-local memory (`packages/cluster-mesh/src/runtime/custody-state.ts:29-72`; `api/src/services/cluster-mesh/invocation-verifier.ts:53,75-79`) and `PostgresClusterMeshRuntimeStore` opens per-method transactions (`api/src/services/cluster-mesh/postgres-runtime-store.ts:143,224,287`) with no shared tx port (`packages/cluster-mesh/src/persistence/ports.ts:51-63`).

## Deployment & Connection Topology
- **Primary DB:** `api` and `auth-idp` share one `postgres` StatefulSet/service (`POSTGRES_DB: app`) via `DATABASE_URL` (`api/src/config/env.ts:8`; `docker-compose.yml:11,91-104`; `deploy/k8s/base/20-postgres.yaml:9-10,38`; `deploy/k8s/base/30-api.yaml:124-125`; `deploy/k8s/base/35-auth-idp.yaml:9-11,110-111`). `deploy/k8s/base/45-postgres-app-dbs-job.yaml:156-170` adds separate `pages`/`remote` DBs on that instance; no Track DB or Track DSN exists.
- **Pools:** `api/src/db/client.ts:49,88-89` exports one `pg.Pool` (`pool`) and Drizzle `db` (reused by `cmIdentityUnitOfWork` in `api/src/services/identity/cm-transaction.ts:88,149-169`); Track has no DB connection.

## Missing for One Atomic Transaction
1. Co-located tables in the `app` PostgreSQL primary for `StoredExecutionSessionV1` (E2a/E2b), durable workload `jti` revocation (E7c2), and Track tasks/claims (or an injected Postgres Track write port).
2. A single caller-owned `PoolClient`/Drizzle `tx` boundary spanning session `SELECT ... FOR UPDATE`, `jti` revocation check, and Track write, replacing per-method transactions and `InMemoryCustodyStateStore`.

## Consequence for E7a (Fail-Closed Fence)
- E7a **MUST disable all live/pod Track writes (fail-closed)**; separate preflight reads before Track writes remain prohibited until E2a/E2b, E7c2, and a co-located transactional Track write authority (E7b2a–c) share one verified PostgreSQL transaction.
