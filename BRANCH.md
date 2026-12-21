# Feature: Return-Flow Durable Messaging Store & Dossier Registration (Lots S3a–c + S6)

## Objective
Implement durable SQLite and PostgreSQL backends for `@sentropic/cluster-mesh` messaging (behind the existing `ClusterMeshMessagingPort` and `NativeDrainCoordinatorPort` ports, lifting M01 D-A per owner directive) and the server-side dossier-return registration store and tool contract (lots S3a–c + S6).

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/**` and `BRANCH.md`.
- No changes to `packages/pages/**`, PR #1222 files, `packages/comments/**` (PR #1292), or HTTP routers (lot S4).
- Reuse the existing cluster-mesh SQLite (`openSqliteEngine`, `node:sqlite`) and PostgreSQL (`InjectedPgDriver`, serializable transactions) backend patterns — no new connection layer or dependency.
- Retention default (14 days, purge on close) is a configurable design default, not an owner decision.
- Make-only workflow, no direct Docker commands; `DOCKER_CONTEXT=kiri`; test containers with `--init`; tests under `nice -n 19`, at most 2 workers.
- Clone: `/home/antoinefa/src/sentropic/tmp/clones/rf-s36`, branch `feat/return-flow-messaging-store` from `origin/main` (`9c7a5c869`).
- Environment mapping: `ENV=test-rf-s36`, `API_PORT=9650`, `UI_PORT=5950`, `MAILDEV_UI_PORT=1650`, `ENV` last in every `make` command.
- Never `ENV=dev`, never `make clean-all`, never force-push, never rewrite history, no attribution trailer.
- Atomic commits under 150 lines (lockfile churn excepted); `git add <files>` and `make commit MSG="..."` as separate calls.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/src/messaging/**`
  - `packages/cluster-mesh/src/dossier-return/**`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/tests/messaging-*.spec.ts`
  - `packages/cluster-mesh/tests/messaging-fixture.ts`
  - `packages/cluster-mesh/tests/messaging-durable-fixture.ts`
  - `packages/cluster-mesh/tests/messaging/**`
  - `packages/cluster-mesh/tests/dossier-return*.spec.ts`
  - `packages/cluster-mesh/tests/storage/postgres-messaging.spec.ts`
  - `packages/cluster-mesh/tests/storage/postgres-dossier-return.spec.ts`
  - `packages/cluster-mesh/design/M01-messaging.md`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/**`
  - `packages/comments/**`
  - `packages/artifacts/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `package-lock.json`
  - `api/package-lock.json`
- **Exception process**:
  - [x] BR36-EX1 — Allow conditional path `package-lock.json`: refreshed via `make lock-root` (`packages/cluster-mesh` `0.31.5` -> `0.32.0`, then `0.33.0` -> `0.34.0` after PR #1296 merged on main, 1-line diff each) to satisfy the CI release-train lock-sync check in `changes`. Impact: root workspace lockfile matches `packages/cluster-mesh/package.json`; no dependency graph changes. Rollback: revert this commit (alongside the version bump if reverted).
  - [x] BR36-EX2 — Allow conditional path `api/package-lock.json`: refreshed via `make lock-api` (`@sentropic/cluster-mesh` `0.31.5` -> `0.32.0`, then `0.32.0` -> `0.34.0` after PR #1296 merged on main) to match `packages/cluster-mesh/package.json` and root `package-lock.json`. Impact: zero dependency graph changes. Rollback: revert the lock sync commit.
  - [x] BR36-EX3 — Allow `packages/cluster-mesh/CHANGELOG.md` and `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`: re-version 0.33.0 -> 0.34.0 after origin/main merged PR #1296 (cluster-mesh 0.33.0). The CHANGELOG gains the 0.34.0 entry; the workstation package-surface spec hard-codes the manifest version and must follow the bump. Impact: version pins only, no behavior change. Rollback: revert the version bump commit.

## Feedback Loop
- [ ] attention: Shared Pages + Remote instance takeover table inventory (9 new tables, created idempotently per SQLite DB or PostgreSQL schema): `cm_msg_schema_version`, `cm_msg_messages`, `cm_msg_mailboxes`, `cm_msg_deliveries`, `cm_msg_ack_tombstones`, `cm_msg_drains`, `cm_dossier_mailboxes`, `cm_dossier_registrations`, `cm_dossier_registration_releases`.
- [ ] attention: Owner lifted M01 D-A (2026-12-19): durable persistence uses cluster-mesh SQLite locally and PostgreSQL in the online cluster — the same backends as the memory module. Retention (14 days max, purge on close) is a configurable design default, not an owner decision.
- [ ] attention: F2 alignment: `nativeMessageId` helper emits `<commentId>@<editedAt|orig>@<live|archived>` and `sourceId` is per registration (`dossier-return:<registrationId>`), preventing producer deadlock on `invalid_batch` across edits/archives.
- [ ] attention: F4/F7/F8 alignment: mailboxes are keyed by `(ownerPrincipalId, relay)` with server-minted opaque IDs; requester stores only `{ instance, h2aSessionId }`; `proof` is forced/validated to `'native-required'`; close purges the registration's messages and deliveries (including leased deliveries); health counts expose `{ pending, oldestPendingAt, expiredSinceLastPop, quarantined }` with zero bodies.
- [ ] attention: F3 (Pages MCP resource audience binding) and HTTP/MCP pop+ack routes belong to lot S4 (next PR); `DossierReturnDrain` and `ReceiptStore` belong to lot S5.

## AI Flaky tests
- [ ] No AI flaky tests in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single cohesive PR combining S3a–c + S6 in `@sentropic/cluster-mesh`)
- [ ] **Multi-branch**
- Rationale: S3a–c and S6 share the same package (`@sentropic/cluster-mesh`), the same SQLite/PostgreSQL backend pair, and S6's close-with-purge directly calls S3's durable messaging purge.

## UAT Management (in orchestration context)
- [x] No UI changes; automated unit and PostgreSQL integration tests serve as lot gates.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/testing.md`, `REVIEW-opus.md`, `SUPPORT-PASS.md`, `carbon-output.md`, `REVIEW-decision-module-opus.md`.
  - [x] Confirm clone `/home/antoinefa/src/sentropic/tmp/clones/rf-s36` and branch `feat/return-flow-messaging-store` from `origin/main` `9c7a5c869`.
  - [x] Inspect `packages/cluster-mesh/src/messaging`, `storage/sqlite`, `storage/postgres`, `engram-memory`, `storage/identity`.
  - [x] Confirm port allocation `API_PORT=9650 UI_PORT=5950 MAILDEV_UI_PORT=1650 ENV=test-rf-s36` and `DOCKER_CONTEXT=kiri`.
  - [x] Confirm PR #1222 and PR #1292 file sets do not overlap with this branch.
  - [x] Record shared Pages + Remote table inventory in Feedback Loop.

- [x] **Lot 1 — S3a: Durable messaging schema, contracts & shared core**
  - [x] Add `src/messaging/durable-contracts.ts` (session abstraction, options, health counts, purge & owner-binding ports).
  - [x] Add `src/messaging/durable-schema.ts` (idempotent DDL for `cm_msg_messages`, `cm_msg_mailboxes`, `cm_msg_deliveries`, `cm_msg_ack_tombstones`, `cm_msg_drains` in SQLite and PostgreSQL dialects).
  - [x] Add `src/messaging/durable-sql-helpers.ts` (row decoders, byte accounting, expiry/tombstone cleanup helpers).
  - [x] Add `src/messaging/durable-messaging-store.ts` (put/pop/subscribe/ack/drain fence/importBatch/health/purge/owner-binding over the session port).
  - [x] Add `src/messaging/durable-drain-ops.ts` (acquire/renew/release/importBatch extracted to keep files compact).
  - [x] Update `src/messaging/index.ts` (types only — no eager `node:sqlite` or `pg` import in root barrel).

- [x] **Lot 2 — S3b: SQLite & PostgreSQL messaging backend bindings**
  - [x] Add `src/messaging/sqlite.ts` (`openSqliteMessagingStore` using `openSqliteEngine`, `node:sqlite`, `BEGIN IMMEDIATE`).
  - [x] Add `src/messaging/postgres.ts` (`createPostgresMessagingStore` using `InjectedPgDriver`, serializable tx with `40001`/`40P01` retry).
  - [x] Export `./messaging/sqlite` and `./messaging/postgres` in `packages/cluster-mesh/package.json`.

- [x] **Lot 3 — S3c: Shared messaging suites across in-memory, SQLite & PostgreSQL**
  - [x] Parameterize `tests/messaging-fixture.ts` and `tests/messaging-{core,core-depth,authorization,capacity-expiry,fail-closed,native-drain,handoff}.spec.ts` to run against in-memory and SQLite (and PostgreSQL when `CM_PG_URL` is set).
  - [x] Add `tests/messaging-durable.spec.ts` (restart durability, owner-principal fail-closed refusal on pop/ack/subscribe, workstation pop/ack-only port, schema-failure quarantine, health counts with zero bodies, purge incl. leased deliveries).
  - [x] Add `tests/storage/postgres-messaging.spec.ts` (enrols shared and durable messaging specs in CI postgres lane).

- [x] **Lot 4 — S6: Dossier-return registration store, backends & tool contract**
  - [x] Add `src/dossier-return/contracts.ts` (types, closed input validation, minimal requester `{ instance, h2aSessionId }`, `proof: 'native-required'`, opaque IDs, 14-day configurable default retention, F2 `nativeMessageId` and `sourceId` helpers).
  - [x] Add `src/dossier-return/schema.ts` (idempotent DDL for `cm_dossier_mailboxes`, `cm_dossier_registrations`, `cm_dossier_registration_releases`).
  - [x] Add `src/dossier-return/store.ts` (dialect-neutral server-side registration store: register with idempotency on `(artifactId, releaseId, relay)`, republish append, list/get, `hasOpenRegistration`, close with purge).
  - [x] Add `src/dossier-return/sqlite.ts` and `src/dossier-return/postgres.ts` (same backend pair as messaging and memory).
  - [x] Add `src/dossier-return/tools.ts` (`artifacts_dossier_return_register` and `artifacts_dossier_return_close` MCP tool definitions and fail-closed executors).
  - [x] Add `src/dossier-return/index.ts` and export `./dossier-return`, `./dossier-return/sqlite`, `./dossier-return/postgres` in `packages/cluster-mesh/package.json`.
  - [x] Add `tests/dossier-return-registration.spec.ts` and `tests/storage/postgres-dossier-return.spec.ts`.

- [x] **Lot 5 — Docs, version bump & quality gates**
  - [x] Update `packages/cluster-mesh/design/M01-messaging.md` noting D-A lifted by owner (2026-12-19) for SQLite/PostgreSQL backends.
  - [x] Bump `packages/cluster-mesh/package.json` version (strictly greater than npm published version).
  - [x] Run `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make build-cluster-mesh` (`DOCKER_CONTEXT=kiri ENV=test-rf-s36`).
  - [x] Run `make test-cluster-mesh` on messaging and dossier-return specs (SQLite + in-memory).
  - [x] Run `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test` on `tests/storage/postgres-messaging.spec.ts` and `tests/storage/postgres-dossier-return.spec.ts`.
  - [x] Run `make scope-check` before every commit.

- [ ] **Lot 6 — Final validation & PR**
  - [x] Push `feat/return-flow-messaging-store` and open ready (non-draft) PR (#1293) using `BRANCH.md` content plus the takeover table inventory.
  - [ ] Monitor PR CI via `gh` and resolve any branch-caused red jobs.
  - [ ] Run `make clean-node-modules`, `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-down ENV=test-rf-s36`, and `make down ENV=test-rf-s36`.

- [x] **Lot 7 — Review fix round (Mistral CHANGES REQUESTED)**
  - [x] Add `cm_msg_schema_version` table and versioned migrations (`applyMessagingMigrations`, `MESSAGING_SCHEMA_VERSION = 2`) with additive `fence_lease_id` column and missing indexes (`lease_subscription_id`, `lease_id`, `lease_expires_at`, `expires_at`, `fence_lease_id`).
  - [x] Bound `cleanupDurableState` with `LIMIT` + set-based deletes and add `DurableCleanupScheduler` throttling (`cleanupBatchSize` / `cleanupIntervalMs`); remove N+1 purge loops and full-table `cm_msg_drains` scan.
  - [x] Wire `retentionMs` as storage `expires_at` ceiling without mutating wire payload; document `purgeRegistration` trust boundary in `durable-contracts.ts`.
  - [x] Add `tests/messaging-durable-evolution.spec.ts` and `tests/messaging-durable-cleanup.spec.ts`, enrolled in `tests/storage/postgres-messaging.spec.ts`.
  - [x] Sync `api/package-lock.json` via `make lock-api` (`@sentropic/cluster-mesh` `0.32.0`, `@sentropic/auth-hono` `0.19.3`, `BR36-EX2`).
  - [x] Check PR #1296 status before pushing: still open on 2026-12-20, so keep `0.32.0` until #1296 merges.

- [x] **Lot 8 — Re-version above main (PR #1296 merged, binding 20/12 11:5x)**
  - [x] Merge `origin/main` (PR #1296 workstation core, cluster-mesh 0.33.0) as a merge commit.
  - [x] Bump `packages/cluster-mesh/package.json` to `0.34.0` (next free minor above main `0.33.0`; adds API).
  - [x] Update dependent ranges: `catalog.ts` comments range `>=0.21.0 <0.35.0`, `registry.spec.ts` next unqualified minor `0.35.0`, `host-entry.ts` publisher `0.34.0`, packaging fixtures `0.34.0` tgz pins, `workstation/package-surface.spec.ts` manifest version `0.34.0`.
  - [x] Add `CHANGELOG.md` 0.34.0 entry (BR36-EX3).
  - [x] Sync root `package-lock.json` and `api/package-lock.json` to `0.34.0` (BR36-EX1/EX2).
  - [ ] Run publish-related checks bounded (typecheck, build, messaging/dossier-return tests).
  - [ ] Push once, watch CI green.

- [x] **Lot 9 — Resync + re-version above main 0.35.0 (binding 20/12 18:1x)**
  - [x] Merge `origin/main` (`de1610ddb`, PR #1282 gitlive-sloc, cluster-mesh 0.35.0) as a merge commit, no rebase/force.
  - [x] Resolve conflicts keeping both sides: BRANCH.md (keep this branch's plan), lockfiles (regenerate), CHANGELOG.md (both 0.39.0 and 0.35.0 entries), package.json (0.39.0), host-entry.ts (publisher 0.39.0), catalog.ts (comments range `>=0.21.0 <0.40.0`), registry.spec.ts (next unqualified minor `0.40.0`), packaging fixtures (0.39.0 tgz pins), package-surface.spec.ts (main's version-agnostic form).
  - [x] Re-version `packages/cluster-mesh/package.json` to `0.39.0` (allocation: #1298=0.36.0, #1300=0.37.0, #1292=0.38.0, #1293=0.39.0).
  - [x] Add `CHANGELOG.md` 0.39.0 entry (supersedes the 0.34.0 entry from Lot 8).
  - [x] Regenerate root `package-lock.json` and `api/package-lock.json` via `make lock-root` / `make lock-api` (both report "up to date" — lockfiles already in sync at 0.39.0 from merge resolution).
  - [x] Run publish-related checks bounded: `make typecheck-cluster-mesh`, `make lint-cluster-mesh` (0 errors), `make build-cluster-mesh`, `make test-cluster-mesh SCOPE=tests/messaging` (66 passed), `SCOPE=tests/dossier-return` (4 passed), `SCOPE=tests/modules` (108 passed), `SCOPE=tests/workstation` (32 passed).
  - [x] Push once, watch CI fully green (head `1d1c37bdf`, all jobs SUCCESS/SKIPPED).

- [x] **Lot 10 — Restore dropped subpath exports (Helium delta review CHANGES REQUESTED, binding 20/12 21:1x)**
  - [x] Restore the 5 PR #1293 subpath exports dropped by merge `bb494cfec5` in `packages/cluster-mesh/package.json`: `./messaging/sqlite`, `./messaging/postgres`, `./dossier-return`, `./dossier-return/sqlite`, `./dossier-return/postgres` — inserted after `./storage/sqlite`, alongside main's 6 `./workstation/*` exports; version stays `0.39.0`.
  - [x] Pin the 5 exports in `tests/workstation/package-surface.spec.ts` (new `EXPECTED_RETURN_FLOW_EXPORTS` block + dedicated test).
  - [x] Bounded checks: `make scope-check` PASS, `make test-cluster-mesh SCOPE=tests/workstation` (33 passed incl. new surface test), `make typecheck-cluster-mesh` PASS, `make build-cluster-mesh` PASS (dist artifacts match export paths), `make lint-cluster-mesh` (0 errors), `SCOPE=tests/messaging` (66 passed). Note: `SCOPE=tests/dossier-return` SQLite tests time out at 5000ms under `nice -n 19` in this lane — reproduced on clean HEAD `1d1c37bdf` (pre-existing, CI green on that head).
