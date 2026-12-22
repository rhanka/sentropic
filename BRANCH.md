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
  - J2-2: `packages/pages/Makefile`; JP-2: `packages/pages/shell/svelte/src/{Reader.svelte,reader-bridge.ts,api.ts}` and the test files listed in Lot 2b
- **Forbidden Paths**: every other path, including `docker-compose*.yml` and `.github/workflows/**`.
- **Conditional Paths** (`BRJP1-EXn` or `BRJ22-EXn` required): `.github/workflows/ci.yml`, `Makefile`, `scripts/security/sca-gate.test.mjs`, root `package-lock.json`, `packages/pages/README.md`.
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
  - [x] `BRJP1-EX5` (approved by the conductor): `packages/pages/server/comments/driver.ts`, `packages/pages/server/v1/artifacts.ts`, `packages/pages/tests/comments-driver.test.ts` and `packages/pages/tests/database-connection-loss.test.ts` (new).
    - Rationale: the comments pools had no `error` listener, and no pool listened to its checked-out connections, so a PostgreSQL restart stopped Pages.
    - Impact: `driver.ts`, `v1/artifacts.ts` and `comments-driver.test.ts` now differ from production (`280d4632a`). An idle connection lost logs one fixed line, without address, credential or content. A request that loses its connection gets a 5xx answer and the next one works.
    - Rollback: revert the commits.

  - [x] `BRJ22-EX1` (approved by the conductor): `.github/workflows/ci.yml`, one step in `validate-pages`.
    - Rationale: the database suites must run in CI. Impact: 4 min 23 s more per run, measured in `validate-pages` job 157325651309. Rollback: remove the step.
  - [x] `BRJ22-EX2` (requested by the conductor, review finding F4): root `Makefile`, the two comment lines above `PAGES_TEST_INSTALL`.
    - Rationale: they still described the deleted nested package. Impact: none, comment only. Rollback: restore the lines.

## Feedback Loop
- [x] `BRJP1-FL1` — `acknowledge` (conductor): `@sentropic/cluster-mesh` 0.45.0 declares Node `>=24.15.0 <25 || >=25.9.0`, while the Pages gates and `Dockerfile` run Node 22.22.1. npm only warns. `@sentropic/engram-live` 0.2.0-pre.1 declares Node 20, 22 or 24, so Node 26 warns too. Production will run Pages on Node 26 in the joint image, where the six suites pass; the current gate stays on Node 22.
- [x] `BRJP1-FL2` — `acknowledge`: 14 tests of the updated suites need a database and skip here. The gate of J2-2 must prove them with cluster-mesh 0.45.0. Done locally (45/45, Lot 2b) and in CI: `validate-pages` job 157325651309, commit `4794f5e46`, Node 22.22.1 gate image, 379 tests, 377 pass, 2 skip.
- [x] `BRJP1-FL3` — `acknowledge`: `install-pages-comments` in `packages/pages/Makefile` is dead since the nested package is gone. J2-2 owns that file and removes the target. Done.
- [x] `BRJP1-FL4` — `acknowledge`: `make lock-root` kept the stale nested `jose` 6.2.18 for an exact 5.10.0 pin. Its entry and the SDK entry under `packages/pages` were removed, then `make lock-root` resolved them again.
- [x] `BRJP1-FL5` — `acknowledge`: in the root workspace only, root overrides give Pages `@hono/node-server` 2.1.6 and `svelte` 5.56.8. The Pages lock, used by its gates and image, has the pinned versions.
- [x] `BRJP1-FL6` — `acknowledge`: the full Pages suite never finished in one local run, because the `kiri` Docker host restarts and because AppArmor blocks `kill` between processes of the container.
  - Full run: 300 passed, 26 skipped, 0 failed, then the host stopped before `v0-server` and `v0-sharing` reported.
  - These two files, run alone: 14 of 15 passed with `PAGES_TEST_APPARMOR=unconfined` and no browser. The 15th needs the browser and passed in the default run.
  - Closed by CI: `validate-pages` job 157325651309, commit `4794f5e46`. `test-pages`: 372 tests, 335 pass, 0 fail. `test-pages-db`: 379 tests, 377 pass, 0 fail, the 2 expected skips.
- [ ] `BRJP1-FL7` — `attention`: `sentropic-apps` keeps the defect of `BRJP1-EX5` until Pages is delivered by the joint image.
- [x] `BRJP1-FL8` — `clarification`: a listener on both pools was not enough. `pg-pool` only listens to idle connections, so a connection lost while checked out still stopped the process (seen in the test). Each connection of the comments and content pools now has its own listener. The session pool of `server/app.ts` only runs single `pool.query` calls, which `pg-pool` protects: its test passes without a change, so the file stays as in production.

- [x] `BRJ22-FL1` — `clarification`: with a named Docker network, 14 of 21 database tests failed: Docker DNS stalled (`EAI_AGAIN` after 5 s, connection timeout after 2 s) while PostgreSQL was up. The suite now shares the network namespace of PostgreSQL and uses `127.0.0.1`.
- [x] `BRJ22-FL2` — `attention`: the local Docker host stops without notice and its client can then wait for ever. The gate checks PostgreSQL every 5 s, ends the run and says that the outcome is not a test result. Seen working on real stops.
- [x] `BRJ22-FL3` — `clarification`: on a busy disk (I/O pressure 24 to 43 %), three local runs got one 503 from the comments storage. The PostgreSQL log of one shows the cause: an `INSERT` cancelled at the 1.5 s statement limit; the two others are `unverified`. The throwaway database now stays in memory. No test timeout changes. A failed run now prints the PostgreSQL log.
- [ ] `BRJ22-FL4` — `attention`: in four local runs `scripts/run-pages-tests.mjs` got no package from `apk`, went on without a browser, and every browser test failed with `executable doesn't exist`. Ten listings replayed alone were complete: the cause of the empty list is `unknown`. Outside the paths of J2-2: the runner should retry, then stop and name the cause.
- [x] `BRJ22-FL5` — `clarification` (review finding F5): the clean install stays proven without the deleted nested-install test. Before the suites, `PAGES_TEST_INSTALL` (root `Makefile`) and `PAGES_DB_SUITE` (`packages/pages/Makefile`) install the committed standalone lock with `npm ci` in an empty container folder. The suites then import the server, hence `@sentropic/cluster-mesh/comments`, `@sentropic/comments` and `pg`, from that tree.
- [x] `BRJ22-FL6` — `clarification`: `tests/comments-listings.test.ts` now differs from production (`280d4632a`), in the teardown of the return-flow test only; no assertion changes. In sentropic-apps run 50946480701 this test failed with an uncaught `terminating connection due to administrator command`: the server ends its pools without waiting, and the forced drop cut one still open. One teardown now closes the HTTP server, the host and the editor, waits until no session is left, then drops the database. The return-flow test completed 14 times with it: 13 passes, and one 503 while creating a comment (`BRJ22-FL3`), never a teardown error. `sentropic-apps` keeps the defect.
- [ ] `BRJ22-FL7` — `attention` (followed by the conductor): the 1.5 s statement limit of `BRJ22-FL3` is a product limit (`DEFAULT_PG_BUDGETS.statementMs`, `@sentropic/cluster-mesh`). The database in memory removes the slow disk from the tests, not from production: there, an equally slow disk would also make a comment request answer 503.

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
  - [x] Taken as is, then changed by `BRJP1-EX5`: `server/v1/artifacts.ts`
  - [x] `package.json` and lock: production versions, except `@sentropic/cluster-mesh` 0.45.0 and `parse5` 8.1.1; `hono` 4.13.23 and `@hono/node-server` 2.1.13 added
  - [x] Deleted: nested `server/comments` package and lock, its install in `Dockerfile` and the root `Makefile`, `tests/comments-lock.test.ts`, `tests/fixtures/comments-lock-plan.json`, `tests/fixtures/comments-resolve-probe.mjs`
  - [x] New assertion: the comments SQL files are identical in cluster-mesh 0.30.0 and 0.45.0
  - [x] Updated tests: `artifacts-host`, `comments-config`, `comments-d12-annotation`, `comments-d12-thread-comment`, `comments-dependencies`, `comments-deploy-migrations`, `comments-lifecycle`, `comments-listings`, `comments-migrate`, `comments-ui` (`tests/*.test.ts`)
  - [x] Kept, sentropic only: `tests/runner-force-exit.test.ts`
  - [x] API, UI and E2E test files of the legacy product: none changed
- [ ] **Lot 2b — Gathered sessions**
  - [x] J2-2: database gate (`packages/pages/Makefile`, one step in `.github/workflows/ci.yml`), target `test-pages-db`
    - [x] One throwaway PostgreSQL named after `ENV`, removed at the end; `SCOPE` and `PAGES_NODE_IMAGE` accepted; only a `test-*` or `e2e-*` `ENV`
    - [x] Without `SCOPE`, every `tests/*.test.ts` file runs, so a new database suite joins without a list to maintain
    - [x] Any skip fails the gate, except the two tests that need Docker (`gate-integrity`, `migration-ledger`); a full run requires exactly these two. Six false reports checked by hand
    - [x] Before: 332 tests, 309 pass, 23 skip (`validate-pages` job 157276539624). The 21 database tests of `790290b3b` each passed at least once through the gate
    - [x] Node 26, once, commit `88de2dccc` (cluster-mesh 0.45.0), `PAGES_NODE_IMAGE=ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd`: 35 tests, 35 pass, 0 skip. Suites: `artifact-sharing-reader`, `artifacts-host`, `comments-config`, `comments-deploy-migrations`, `comments-driver`, `comments-lifecycle`, `comments-listings`, `comments-migrate`, `reader-consent-versions`
    - [x] Node 26 again, commit `2a8c8d4f2`, same image: 41 tests, 41 pass, 0 skip. Same nine suites and `database-connection-loss`
    - [x] Node 22, commit `2a8c8d4f2`: same ten suites with `comments-ui`, `artifact-routes` and `v0-import`, 48 pass, 0 skip, 6 fail because the browser was missing (`BRJ22-FL4`); CI decides for these six
    - [x] `make typecheck-pages lint-pages ... ENV=test-pages-db-gate`, commit `2a8c8d4f2`: 0 errors, 0 warnings
    - [x] With this branch, 45/45 and no skip: `artifact-sharing-reader`, `artifacts-host`, `comments-config`, `comments-dependencies`, `comments-deploy-migrations`, `comments-driver`, `comments-lifecycle`, `comments-listings`, `comments-migrate`, `upload-publish-large-body`
    - [x] Full run, in CI: 379 tests, 377 pass, 2 skip, commit `4794f5e46`, `validate-pages` job 157325651309. Locally `partial`: the Docker host stopped during each of three full runs
    - [ ] Same result in CI on the final head, which adds `BRJP1-EX5` and the teardown of `comments-listings`
    - [x] A run still going after 1800 s (`PAGES_DB_LIMIT`) is stopped with its own message; checked with a limit of 20 s
    - [x] `install-pages-comments` removed (`BRJP1-FL3`)
  - [x] JP-2: reader, 14 files taken as is from sentropic-apps `280d4632a`, 14 equal blob hashes, no difference to justify
    - [x] Source: `shell/svelte/src/Reader.svelte`, `shell/svelte/src/reader-bridge.ts`, `shell/svelte/src/api.ts`. No other shell file differs
    - [x] New tests: `browser-root-publish`, `reader-bridge`, `reader-open`, `reader-renewal` (`tests/*.test.ts`), `tests/fixtures/v0/reader-stack.ts`
    - [x] Updated tests: `reader-consent-first-open`, `reader-cross-bundle`, `reader-deep-link`, `static-page`, `v0-server` (`tests/*.test.ts`), `tests/fixtures/static-page/browser.ts`
    - [x] Left in sentropic-apps: `tests/manifests.test.ts`, `tests/v1-manifests.test.ts`, `tests/fixtures/manifests/*`, `tests/fixtures/v0/image-smoke.ts`, `tests/fixtures/v0/smoke-image.sh`
    - [x] On PostgreSQL, 19/19 and no skip, tree of commit `70a89d89a`, default gate image (Node 22.22.1): `make -f packages/pages/Makefile test-pages-db SCOPE="tests/reader-open.test.ts tests/reader-renewal.test.ts tests/reader-bridge.test.ts tests/comments-ui.test.ts" API_PORT=8762 UI_PORT=5162 MAILDEV_UI_PORT=1062 ENV=test-pages-sync-reader`
    - [x] Same command, commit `4794f5e46`, `PAGES_TEST_APPARMOR=unconfined`, 50/50 and no skip: `browser-root-publish`, `reader-consent-first-open`, `reader-cross-bundle`, `reader-deep-link`, `static-page`, `v0-server`
    - [x] `make typecheck-pages lint-pages ... ENV=test-pages-sync-reader`: 0 errors, 0 warnings, tree of commit `70a89d89a`
- [ ] **Lot 3 — Final validation**
  - [x] With the nine other updated suites, 22 passed and 14 skipped without a database: `make test-pages SCOPE="tests/comments-dependencies.test.ts ..." ... ENV=test-pages-sync-server`
  - [x] Node 26, once, 127/127: `handler`, `mcp-oauth`, `head-prefix`, `focus-csp-i1`, `v0-oidc`, `v0-s3`
  - [x] 19/19: `make test-security-sca-gate-unit ... ENV=test-pages-sync-server`
  - [x] Clean install from the root lock: `make -f packages/remote/Makefile test-remote-workspace SCOPE="tests/enrollment-schema.test.ts" ... ENV=test-pages-sync-server`
  - [x] `make typecheck-pages lint-pages ... ENV=test-pages-sync-server`: 0 errors, 0 warnings
  - [x] `make test-pages ... ENV=test-pages-sync-server`: `partial` locally, green in CI on `4794f5e46` (see `BRJP1-FL6`)
  - [ ] `make test-security-sca-gate ... ENV=test-pages-sync-server`: 12 lock files, 0 unregistered findings; 5 tool-catalog profiles of other packages could not be audited locally, CI decides
  - [x] No package version bump: `@sentropic/pages` is private.
  - [ ] Draft pull request A opened with this file as its source, CI green; the conductor closes #1299 and merges.
