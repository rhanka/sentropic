# Feature: Remote verifies workspaces in-process through Cluster Mesh (`cm_identity`)

## Objective
Remote resolves every catalogue `workspaceId` in its own process, through the Cluster Mesh identity stores over its own PostgreSQL database. The HTTP call to the legacy Sentropic API (`/api/v1/workspaces/:id/remote-verify`) and its two configuration keys are deleted, with no fallback.

## Scope / Guardrails
- Scope limited to `packages/remote/**` and `BRANCH.md`. No change to `packages/cluster-mesh`, no new npm dependency, no lockfile change.
- The four tables are the frozen Cluster Mesh A2.2 tables. No column or table is invented.
- Every miss, error or timeout refuses the workspace. Membership is never cached between catalogue updates.
- Out of scope: export or seed from the legacy database (owner decision), deployment, merge.
- Make-only workflow, no direct Docker commands, `DOCKER_CONTEXT=kiri`.
- `API_PORT=8741 UI_PORT=5141 MAILDEV_UI_PORT=1041`; environments `test-remote-ws*` and `e2e-remote-ws*`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` is the last argument.
- All new text in English. No attribution trailer. No force-push.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/remote/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `api/**`, `packages/cluster-mesh/**`, `packages/pages/**`
  - `**/package.json`, `**/package-lock.json`
  - `Makefile`, `docker-compose*.yml`, `.github/workflows/**`, `rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `scripts/ci/compatibility-classifier.mjs`, `scripts/ci/compatibility-classifier.test.mjs` (`BRWS-EX2`)
- **Exception process**:
  - Declare exception ID `BRWS-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `BRWS-EX1` `acknowledge`: this file replaces the closed-branch content that `main` carried, so its commit exceeds 150 changed lines. Impact: none on product code. Rollback: revert the commit.
- `BRWS-EX2` `acknowledge` (approved by the conductor): classify `packages/remote/deploy/k8s/` as Remote package support. Rationale: these manifests were an unknown area, which requires the full API and UI suites that the workflow does not select. Impact: `validate-remote` alone covers a manifest-only change; it runs the manifest and PostgreSQL suites. Every other package and path stays unknown. Rollback: revert the commit.
- `BRWS-F1` `attention`: the study omits the migration Job's neighbor fingerprint. Creating `cm_identity` changes it on a first run, so the Job would refuse its own migration. The schema joins the owned list of that query.
- `BRWS-F2` `attention`: the study omits the backup row counts and ACL listing, limited to `remote` and `audit`. Both gain `cm_identity`, otherwise a restore test would not cover it.
- `BRWS-F3` `attention`: `cm_identity` is empty after the migration. A session that names a workspace stays hidden until an operator loads tenants, memberships, workspaces and members (owner decision on the source).
- `BRWS-F4` `closed`: the published h2a client names no workspace. Lot 6 assigns such a session to the personal workspace of the enrolled user.
- `BRWS-F5` `attention`: `ci.yml` still runs the interoperability gate with `INTEROP_STRICT=0`. With an empty expected-failure list both modes accept the same results. Removing it needs a workflow change.

## AI Flaky tests
- Not applicable: no AI suite is in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one coherent change in one package.

## UAT Management (in orchestration context)
- The browser gate drives the candidate image. Owner UAT needs a deployed tier and workspace rows, both outside this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the study (sections 1.1, 1.3, 1.4, 2, 3.1 to 3.4, 6) and `packages/remote/README.md`.
  - [x] Verify the branch, the baseline `790290b3b` and the free ports.
  - [x] Verify that `@sentropic/cluster-mesh` 0.30.18 exports `createPostgresIdentityStores`, `createTenantBoundaryPortV1` and `identityA22PostgresDdl`, and that the identity stores are unchanged up to 0.45.0.
- [x] **Lot 1 — In-process verifier**
  - [x] RED: `packages/remote/tests/workspace-verifier.test.ts` (new).
  - [x] GREEN: `packages/remote/src/server/workspace-verifier.ts`.
  - [x] Gate: `make -f packages/remote/Makefile test-remote SCOPE="tests/workspace-verifier.test.ts" ENV=test-remote-ws`
- [x] **Lot 2 — Schema and migration Job**
  - [x] RED: `packages/remote/tests/identity-schema.test.ts` (new), `tests/manifests.test.ts`, `tests/migration-job-pg.test.ts`, `tests/fixtures/migration-job-runner.ts` (updated).
  - [x] GREEN: `deploy/sql/identity-tenancy.sql`, `deploy/sql/kustomization.yaml`, `deploy/k8s/base/migration-job.yaml`, `deploy/k8s/db/base/pgbackup-cronjob.yaml`, `deploy/k8s/db/README.md`.
  - [x] Gate: `make -f packages/remote/Makefile test-remote-manifests test-remote-db ENV=test-remote-ws`
- [x] **Lot 3 — Composition, configuration and startup probe**
  - [x] RED: `tests/workspace-catalogue.test.ts`, `tests/main-startup.test.ts`, `tests/fixtures/enrollment-pg.ts`, `tests/fixtures/live/runtime.ts` (updated).
  - [x] GREEN: `src/main.ts`, `src/config/startup.ts`; delete the HTTP verifier and its tests.
  - [x] Gate: `make -f packages/remote/Makefile typecheck-remote test-remote ENV=test-remote-ws`
- [x] **Lot 4 — Browser gate and documentation**
  - [x] Seed `ws-gate` in `cm_identity`; delete the fake API route (`scripts/candidate-gate.sh`, `tests/browser-gate/gate-server.ts`).
  - [x] Update `deploy/README.md`, `deploy/requests/sentropic-remote.md`, `README.md`.
- [x] **Lot 6 — Sessions that name no workspace**
  - [x] RED: `tests/workspace-catalogue.test.ts`, `tests/catalogue-ui.test.ts`, `tests/migration-job-pg.test.ts`, `tests/interop-verdict.test.ts`, `tests/fixtures/live/peers.ts` (updated).
  - [x] GREEN: `src/server/enrollment-store.ts`, `src/broker/broker.ts`, `src/catalogue/read-model.ts`, `src/server/remote.ts`, `src/main.ts`, `src/ui/catalogue/view.ts`.
  - [x] Empty `tests/interop-gate/expected-failures.json`.
- [x] **Lot 7 — Change classification (`BRWS-EX2`)**
  - [x] `make test-ci-compatibility test-ci-consumer-contracts ENV=test-remote-ws-ci`
- [ ] **Lot 5 — Final validation**
  - [ ] API tests: none in scope (`api/**` is forbidden). UI tests: `packages/remote/tests/catalogue-ui.test.ts` and `tests/workspace-catalogue.test.ts` (existing, in `test-remote`).
  - [ ] `make -f packages/remote/Makefile typecheck-remote lint-remote build-remote test-remote ENV=test-remote-ws`
  - [ ] `make -f packages/remote/Makefile test-remote-workspace ENV=test-remote-ws-b`
  - [ ] `make -f packages/remote/Makefile test-remote-packed ENV=test-remote-ws`
  - [ ] `make -f packages/remote/Makefile test-remote-manifests test-remote-pipeline ENV=test-remote-ws`
  - [ ] `make -f packages/remote/Makefile test-remote-db ENV=test-remote-ws`
  - [ ] `make -f packages/remote/Makefile build-remote-image ENV=e2e-remote-ws`
  - [ ] `make -f packages/remote/Makefile test-remote-image ENV=e2e-remote-ws`
  - [ ] E2E: `make -f packages/remote/Makefile test-remote-browser ENV=e2e-remote-ws` (`tests/browser-gate/gate-driver.mjs`)
  - [ ] `make -f packages/remote/Makefile test-remote-interop ENV=e2e-remote-ws`
  - [ ] UAT (browser gate): the signed-in catalogue lists both `ws-gate` sessions, and control, refusal, cancellation and the two expiries behave as before.
  - [ ] Push and open the draft PR with this file as its source.
