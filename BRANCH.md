# Feature: Bring the production Pages server back into packages/pages (JP-1, `feat/pages-sync-server`)

## Objective
- [ ] Synchronise the Pages server and its dependencies with production (`sentropic-apps` `280d4632a`, `apps/pages`): the refused-upload fix (#132) first, then the single dependency tree (#118) on `@sentropic/cluster-mesh` 0.45.0.
- [ ] Pull request A also gathers, by cherry-pick, J2-2 (database gate) and JP-2 (reader). Each session adds its own paths and lots to this file.

## Scope / Guardrails
- [x] Branch verified from `origin/fix/sca-parse5-e2e-image` `639b47724` (#1315); isolated clone `tmp/clones/pages-sync-server`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8761 UI_PORT=5161 MAILDEV_UI_PORT=1061 `ENV=test-pages-sync-server` last. One test container at a time.
- [x] `sentropic-apps` is read-only (`git show 280d4632a:<path>`). A file taken as is has the same Git blob hash in both repositories.
- [x] Commits of at most 150 changed lines, lock files and whole-file deletions excepted; no attribution trailer; no force-push.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/pages/server/app.ts`, `packages/pages/server/router.ts`, `packages/pages/server/v1/artifacts.ts`
  - `packages/pages/package.json`, `packages/pages/package-lock.json`, `packages/pages/Dockerfile`
  - `packages/pages/server/comments/package.json`, `packages/pages/server/comments/package-lock.json` (deleted)
  - `packages/pages/tests/**`, only the files listed in Lots 1 and 2
- **Forbidden Paths**: every other path, including `docker-compose*.yml`, `.github/workflows/**`, `packages/pages/shell/**` (JP-2) and `packages/pages/Makefile` (J2-2).
- **Conditional Paths** (`BRJP1-EXn` required): `Makefile`, `scripts/security/sca-gate.test.mjs`, root `package-lock.json`, `packages/pages/README.md`.
- **Exception process**:
  - [x] `BRJP1-EX1` (approved by the conductor): root `Makefile` lines 2304 and 2307, remove the second install in `server/comments`.
  - [x] `BRJP1-EX2` (approved by the conductor): `scripts/security/sca-gate.test.mjs` line 117, remove `packages/pages/server/comments` from the fixed list of lock files.
    - Rationale: the nested package no longer exists. Impact: Pages gates and the security gate. Rollback: restore the lines.
  - [x] `BRJP1-EX3` (approved by the conductor): regenerate the root `package-lock.json` with `make lock-root`, in its own commit.
    - Rationale: `packages/pages` is a root workspace, so the root lock copies its dependencies and must follow its manifest.
    - Impact: every install made from the repository root. Only `packages/pages` entries change; `node_modules/jose` keeps its version and loses its `peer` flag. No new install script, no source outside the npm registry.
    - Rollback: revert that commit together with the manifest change.
  - [x] `BRJP1-EX4` (approved by the conductor): `packages/pages/README.md`, only the text about the deleted nested package.
    - Rationale: the README still describes a nested `server/comments` lock. Impact: documentation only. Rollback: restore the line.

## Feedback Loop
- [x] `BRJP1-FL1` — `acknowledge` (conductor): `@sentropic/cluster-mesh` 0.45.0 declares Node `>=24.15.0 <25 || >=25.9.0`, while the Pages gates and `Dockerfile` run Node 22.22.1. npm only warns. `@sentropic/engram-live` 0.2.0-pre.1 declares Node 20, 22 or 24, so Node 26 warns too. Production will run Pages on Node 26 in the joint image, where the six suites pass; the current gate stays on Node 22.
- [ ] `BRJP1-FL2` — `attention`: 14 tests of the updated suites need a database and skip here. The gate of J2-2 must prove them with cluster-mesh 0.45.0.
- [ ] `BRJP1-FL3` — `attention`: `install-pages-comments` in `packages/pages/Makefile` is dead since the nested package is gone. J2-2 owns that file and removes the target.
- [x] `BRJP1-FL4` — `acknowledge`: `make lock-root` kept the stale nested `jose` 6.2.18 for an exact 5.10.0 pin. Its entry and the SDK entry under `packages/pages` were removed, then `make lock-root` resolved them again.
- [x] `BRJP1-FL5` — `acknowledge`: in the root workspace only, root overrides give Pages `@hono/node-server` 2.1.6 and `svelte` 5.56.8. The Pages lock, used by its gates and image, has the pinned versions.
- [ ] `BRJP1-FL6` — `attention`: the full Pages suite never finished in one local run, because the `kiri` Docker host restarts and because AppArmor blocks `kill` between processes of the container.
  - Full run: 300 passed, 26 skipped, 0 failed, then the host stopped before `v0-server` and `v0-sharing` reported.
  - These two files, run alone: 14 of 15 passed with `PAGES_TEST_APPARMOR=unconfined` and no browser. The 15th needs the browser and passed in the default run.

## AI Flaky tests
- [x] None: no AI suite is in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**: JP-1, J2-2 and JP-2 are gathered in one pull request (A).

## UAT Management (in orchestration context)
- [x] No separate UAT: the behaviour is already live in production. Preprod acceptance belongs to the joint cutover.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**: rules, design sections 4.2, 5.1 and 5.2 read; blob hashes compared between both repositories.
- [x] **Lot 1 — Upload fix (#132)**
  - [x] Taken as is: `server/app.ts`, `server/router.ts`
  - [x] New test, taken as is: `tests/upload-publish-large-body.test.ts`
  - [x] Updated tests, taken as is: `tests/artifact-sharing-reader.test.ts`, `tests/fixtures/v0/server-http.ts`
  - [x] 4/4: `make test-pages SCOPE="tests/upload-publish-large-body.test.ts" API_PORT=8761 UI_PORT=5161 MAILDEV_UI_PORT=1061 ENV=test-pages-sync-server`
- [x] **Lot 2 — Dependencies (#118)**
  - [x] Taken as is: `server/v1/artifacts.ts`
  - [x] `package.json` and lock: production versions, except `@sentropic/cluster-mesh` 0.45.0 and `parse5` 8.1.1; `hono` 4.13.23 and `@hono/node-server` 2.1.13 added
  - [x] Deleted: nested `server/comments` package and lock, its install in `Dockerfile` and the root `Makefile`, `tests/comments-lock.test.ts`, `tests/fixtures/comments-lock-plan.json`, `tests/fixtures/comments-resolve-probe.mjs`
  - [x] New assertion: the comments SQL files are identical in cluster-mesh 0.30.0 and 0.45.0
  - [x] Updated tests: `artifacts-host`, `comments-config`, `comments-d12-annotation`, `comments-d12-thread-comment`, `comments-dependencies`, `comments-deploy-migrations`, `comments-lifecycle`, `comments-listings`, `comments-migrate`, `comments-ui` (`tests/*.test.ts`)
  - [x] Kept, sentropic only: `tests/runner-force-exit.test.ts`
  - [x] API, UI and E2E test files of the legacy product: none changed
- [ ] **Lot 2b — Gathered sessions**
  - [ ] J2-2: database gate (`packages/pages/Makefile`, one step in `.github/workflows/ci.yml`)
  - [ ] JP-2: reader (`packages/pages/shell/svelte/src` and its tests)
- [ ] **Lot 3 — Final validation**
  - [x] With the nine other updated suites, 22 passed and 14 skipped without a database: `make test-pages SCOPE="tests/comments-dependencies.test.ts ..." ... ENV=test-pages-sync-server`
  - [x] Node 26, once, 127/127: `handler`, `mcp-oauth`, `head-prefix`, `focus-csp-i1`, `v0-oidc`, `v0-s3`
  - [x] 19/19: `make test-security-sca-gate-unit ... ENV=test-pages-sync-server`
  - [x] Clean install from the root lock: `make -f packages/remote/Makefile test-remote-workspace SCOPE="tests/enrollment-schema.test.ts" ... ENV=test-pages-sync-server`
  - [x] `make typecheck-pages lint-pages ... ENV=test-pages-sync-server`: 0 errors, 0 warnings
  - [ ] `make test-pages ... ENV=test-pages-sync-server`: `partial` locally, CI job `validate-pages` decides (see `BRJP1-FL6`)
  - [ ] `make test-security-sca-gate ... ENV=test-pages-sync-server`: 12 lock files, 0 unregistered findings; 5 tool-catalog profiles of other packages could not be audited locally, CI decides
  - [x] No package version bump: `@sentropic/pages` is private.
  - [ ] Draft pull request A opened with this file as its source, CI green; the conductor closes #1299 and merges.
