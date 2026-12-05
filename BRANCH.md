# Feature: Postgres uploads adapter keeps the staged file pageSessionId

## Objective

- [ ] Ship `@sentropic/artifacts` 0.2.30 where the Postgres uploads adapter returns the `pageSessionId` of staged files, so `artifacts_list_assets {pageSessionId}` and the upload page « Review files » list the files committed through a browser page.

## Scope / Guardrails

- [x] Worktree `tmp/artifacts-pg-session`, branch `fix/artifacts-pg-upload-page-session`, baseline `origin/main` `6dcd3d9515`.
- [x] Tests run with `ENV=test-artifacts-pg-session` (ENV last); ports `API_PORT=9051 UI_PORT=5251 MAILDEV_UI_PORT=1151`; never `ENV=dev`.
- [x] Make-only workflow; no Python; no writes under `/tmp` on the host.
- [x] Out of scope: the https-only S3 origin rule of the upload page (by design).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/artifacts/src/**`
  - `packages/artifacts/tests/**`
  - `packages/artifacts/package.json`
  - `packages/artifacts/CHANGELOG.md`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**` (version alignment only)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.github/**`
  - `.track/**`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/artifacts/migrations/**` (only if a column is missing)
  - `package-lock.json`
  - `api/src/services/mcp/cluster-registry.ts`
  - `api/tests/api/app-mcp-installed.test.ts`
  - `api/tests/api/app-mcp-registry.test.ts`
  - `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop

- [x] `acknowledge` No migration: `artifacts.uploads.page_session_id` (0009) already persists the page, and `artifacts.staged_files.upload_id` cascades from `artifacts.uploads.id`; the adapter maps the staged file page through that join.
- [x] BR-EX1: Bump the `packages/artifacts` workspace version in the root `package-lock.json` (precedent PR #1122). Impact: one version line. Rollback: revert the release commit.
- [x] BR-EX2: Repin the APP-P1 manifest digest for 0.2.30 (`9ce4558f…`, computed from the RADAR profile; 0.2.29 value re-verified), as required for each artifacts release (precedent PR #1122). Impact: four API files, digest values, one version assertion and one comment. Rollback: revert the repin commit.
- [x] BR-EX3: Match the cluster-mesh tuple assertion (`packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts`) to the verified artifacts 0.2.30 sibling archive integrity (precedent PR #1122). Impact: one expected integrity string. Rollback: revert the fixture commit.
- [ ] `attention` Local `make test-artifacts`: 1066 passed; only `tests/sqlite-blob-placement.test.ts` and `tests/sqlite-conformance.test.ts` fail with `Test timed out in 5000ms` (host load average 36; a scoped rerun failed a different subset). The SQLite adapter is not changed by this branch; CI `validate-artifacts` is the reference run.

## AI Flaky tests

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for one package fix and its release alignment.

## UAT Management (in orchestration context)

- UAT checkpoints are listed inside Lot 1 and Lot 2.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the worktree branch and read the adapter, the in-memory store and the consumers (`src/http.ts` list_assets filter, `src/server/upload-page.ts`).
  - [x] Check the schema: `page_session_id` exists on `artifacts.uploads`, not on `artifacts.staged_files`.
- [ ] **Lot 1 — Postgres pageSessionId on staged files**
  - [x] RED: add `packages/artifacts/tests/postgres-uploads.integration.test.ts` (stage with a page, list filtered by that page) and capture the failure.
  - [x] Map `pageSessionId` in `getStagedFile`, `listStagedFiles` and `listExpiredStaged` of `src/adapters/postgres-uploads.ts`.
  - [x] Parity: the same assertions on the memory store in the same file.
  - [x] GREEN: `make test-artifacts-integration SCOPE=tests/postgres-uploads.integration.test.ts ENV=test-artifacts-pg-session`.
  - [ ] Lot gate:
    - [x] `make typecheck-artifacts ENV=test-artifacts-pg-session` + `make lint-artifacts ENV=test-artifacts-pg-session`
    - [ ] `make test-artifacts ENV=test-artifacts-pg-session`
    - [x] `make test-artifacts-integration SCOPE=tests/postgres-uploads.integration.test.ts ENV=test-artifacts-pg-session`
- [ ] **Lot 2 — Release 0.2.30 and final validation**
  - [x] Bump `packages/artifacts/package.json` and `ARTIFACTS_PROVIDER_VERSION` to 0.2.30 with a CHANGELOG entry.
  - [x] Repin the APP-P1 manifest digest for 0.2.30 in the API (BR-EX2).
  - [x] Align the cluster-mesh selected packaging fixture and tuple assertion with artifacts 0.2.30 (`make pack-candidate-siblings` with a pull_request manifest context, then `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock`).
  - [x] Push the branch and open the PR.
  - [ ] CI `validate-artifacts` green.
  - [ ] UAT: on a Postgres host, stage files through the upload page and confirm « Review files » lists them and the page can publish.
  - [ ] Remove BRANCH.md at merge-prep after CI and UAT.
