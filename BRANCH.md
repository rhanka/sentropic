# Feature: Pages database gate (J2-2)

## Objective
- [ ] Run the Pages database suites in sentropic CI. Today 21 database tests skip on every run, because no gate gives them a PostgreSQL.

## Scope / Guardrails
- [x] Branch `feat/pages-db-gate`, from `origin/main` `790290b3b`, in the clone `tmp/clones/pages-db-gate`.
- [x] Specification: J6 design, sections 5.1 and 5.3 "J2-2" (conductor file `.tmp/rv/pages-j6/DESIGN.md`).
- [x] Make-only workflow, no direct Docker commands, `DOCKER_CONTEXT=kiri`, one test container set at a time.
- [x] `API_PORT=8764 UI_PORT=5164 MAILDEV_UI_PORT=1064 ENV=test-pages-db-gate`, `ENV` last. Never `ENV=dev`, never `make clean-all`.
- [x] No test timeout is raised. No assertion changes unless it is proven wrong.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/pages/Makefile`
  - `packages/pages/tests/**` (only to fix a failure that the gate reveals)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/server/app.ts`, `packages/pages/server/router.ts`, `packages/pages/package.json`, Pages lock files (lane JP-1)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/ci.yml` (`BRJ22-EX1`)

## Feedback Loop
- [x] `BRJ22-EX1` `acknowledge` (conductor): `.github/workflows/ci.yml`, one step in `validate-pages`. Reason: the gate must run in CI. Impact: about 2 min more per run. Rollback: remove the step.
- [x] `BRJ22-FL1` `clarification`: the first full run failed 14 of 21 database tests, with `getaddrinfo EAI_AGAIN pages-pg` after 5 s or `Connection terminated due to connection timeout` after 2 s. Cause: name resolution by Docker DNS stalled on the loaded host; PostgreSQL was up. Fix: the suite shares the network namespace of PostgreSQL and uses `127.0.0.1`. No name, no dedicated network, no timeout change.
- [x] `BRJ22-FL2` `attention`: the local Docker host stops without notice and its client can then wait for ever. The gate checks PostgreSQL every 5 s, ends the run and says that the outcome is not a test result. Seen working on a real stop (21/12, 21:24).
- [x] `BRJ22-FL3` `attention`: `tests/v0-server.test.ts:131` needs `PAGES_TEST_APPARMOR=unconfined` on a host whose AppArmor denies signals between processes of a container. Same local opt-in as the root `test-pages`, refused in CI.

## AI Flaky tests
- [x] N-A: no AI test in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: the conductor gathers this lane with J2-1, J2-3 and J2-4 in one pull request.

## UAT Management (in orchestration context)
- [x] N-A: test tooling only, no user surface.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the template and the design sections.
  - [x] Check the ports, the branch and the clone.
  - [x] Record the baseline: `validate-pages` job 157276539624 runs 332 tests, 309 pass, 23 skip (21 without a database, 2 without Docker).

- [ ] **Lot 1 — Database gate**
  - [x] Add `test-pages-db` to `packages/pages/Makefile`: one throwaway PostgreSQL, named after `ENV`, removed at the end.
  - [x] Without `SCOPE`, run every `tests/*.test.ts` file: a new database suite joins without a list to maintain.
  - [x] Accept `SCOPE` and `PAGES_NODE_IMAGE`. Refuse an `ENV` other than `test-*` or `e2e-*`.
  - [x] Fail on any skip, except the two tests that need Docker (`tests/gate-integrity.test.ts:33`, `tests/migration-ledger.test.ts:34`). A full run requires exactly these two.
  - [x] Fail with a clear message when PostgreSQL disappears during the run.
  - [x] Add the CI step (`BRJ22-EX1`).
  - [ ] Lot gate:
    - [x] **Pages tests, existing, that now run**
      - [x] `tests/artifact-routes.test.ts`, `tests/artifact-sharing-reader.test.ts`, `tests/artifacts-host.test.ts`
      - [x] `tests/comments-config.test.ts`, `tests/comments-deploy-migrations.test.ts`, `tests/comments-driver.test.ts`
      - [x] `tests/comments-lifecycle.test.ts`, `tests/comments-listings.test.ts`, `tests/comments-migrate.test.ts`
      - [x] `tests/comments-ui.test.ts`, `tests/reader-consent-versions.test.ts`, `tests/v0-import.test.ts`
    - [x] **Pages tests, new or updated**: none
    - [x] Scoped: `make -f packages/pages/Makefile test-pages-db SCOPE="tests/comments-driver.test.ts" API_PORT=8764 UI_PORT=5164 MAILDEV_UI_PORT=1064 ENV=test-pages-db-gate`
    - [ ] Full: `make -f packages/pages/Makefile test-pages-db API_PORT=8764 UI_PORT=5164 MAILDEV_UI_PORT=1064 ENV=test-pages-db-gate` (the local Docker host stopped during two full runs; the last one had run 224 tests with exactly the 2 expected skips; its only failure, a 10 s HTTP fixture timeout at a load of 50, passes when rerun; CI must confirm the whole run)
    - [x] Node 26, once: the nine suites without a browser, with `PAGES_NODE_IMAGE=ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd` (32 tests, 32 pass, 0 skip)
    - [x] The gate refuses an unexpected skip, a missing or extra skip in a full run, a run where nothing passes, and a failed suite (false reports, checked once by hand)
    - [x] API, UI and E2E tests of the legacy product: N-A, none touched

- [x] **Lot N-2** UAT
  - [x] N-A: no user surface.

- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: no `spec/BRANCH_SPEC_EVOL.md`.

- [ ] **Lot N — Final validation**
  - [x] Package version bump: N-A, `@sentropic/pages` is private and no `src/**` changes.
  - [ ] CI confirms the full gate on the grouped pull request, with 2 skips.
  - [ ] The conductor opens the pull request, then removes `BRANCH.md` before the merge.
