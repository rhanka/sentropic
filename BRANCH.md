# Feature: Comments lifecycle authorship (CA3b)

## Objective
- [ ] Add an optional authorship port to the installed comments services, enforce it on archive, restore and tombstone, and return the shared archive state with each listed object.

## Scope / Guardrails
- [x] Work in `tmp/ca3b` on `feat/comments-ca3b-lifecycle-authorship` with Make targets and `ENV=test-ca3b` last.
- [x] Ports `API_PORT=9071 UI_PORT=5271 MAILDEV_UI_PORT=1171`; never `ENV=dev`; never `make clean-all`.
- [x] `@sentropic/comments` stays unchanged. CA3a (revision authorship) and removal are out of scope.
- [ ] Push the branch and open a PR. Never merge, tag or publish.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/comments/**`
  - `packages/cluster-mesh/tests/comments-authorship.spec.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/**`
  - `.track/**`
  - `packages/comments/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/src/modules/catalog.ts` (BR-CA3B-EX1)
  - `packages/cluster-mesh/tests/modules/registry.spec.ts` (BR-CA3B-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (BR-CA3B-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BR-CA3B-EX1)
  - `package-lock.json` (BR-CA3B-EX1)
  - `api/package-lock.json` (BR-CA3B-EX1)
  - `ui/package-lock.json` (BR-CA3B-EX1)
- **Exception process**:
  - [x] BR-CA3B-EX1 — `attention`: the 0.29.0 minor bump requested by the brief moves the self-qualified comments leaf range (`<0.29.0` to `<0.30.0`) and its refusal witness (0.29.0 to 0.30.0), the selected packaging fixture tarball pin, and the three workspace lock version lines, as release 0.28.0 did in `3f3dac61f1`. Impact: version strings only, no behavior. Rollback: revert the release commit.
    - `acknowledge`: conductor confirms BR-CA3B-EX1 (same version-string set as `3f3dac61f1`).

## Feedback Loop
- [x] `attention`: personal archives also reach the authorship port; the port receives `action` and `archiveKind` so the host can allow a personal archive by any holder.
  - `acknowledge`: conductor confirms host policy; recorded in the 0.29.0 CHANGELOG entry.
- [x] `attention`: an idempotent replay of an already committed lifecycle command returns its stored result before the authorship check, so a tombstone replay never reads covered content.
  - `acknowledge`: conductor accepts replay before authorship; recorded in the 0.29.0 CHANGELOG entry.
- [ ] `attention`: local PostgreSQL runs hit storage deadlines (`57014`, 5 s test budget) under host I/O pressure (PSI full about 60%); the unchanged `comments-authority.spec.ts` fails the same way. RED and GREEN are witnessed in the CI lane `comments installed`; no timeout is raised.

## AI Flaky tests
- [x] No AI tests in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** — one module change and its release.
- Rationale: one port, one listing field, one version bump.

## UAT Management (in orchestration context)
- [x] No UI surface: route-level tests are the acceptance.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/comments-ca3b-lifecycle-authorship` on `origin/main` 6dcd3d9515.
  - [x] Read CP-ACCEL rows CA3a/CA3b, H10 and CP5.
  - [x] Scoped run: `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=comments-authorship API_PORT=9071 UI_PORT=5271 MAILDEV_UI_PORT=1171 ENV=test-ca3b`.
- [x] **Lot 1 — RED at the route**
  - [x] Add `packages/cluster-mesh/tests/comments-authorship.spec.ts`: B archives A's thread 403 with the port and 200 without; A and the moderator archive 200; archive then restore toggles the listed state.
  - [x] Witness RED in the CI lane `comments installed` on `ec1164d428` (run 47484545976): B archives A thread `expected 200 to be 403`; no listed state `expected undefined`; 118 other comments tests pass.
- [ ] **Lot 2 — GREEN authorship port and listed state**
  - [x] Pin an optional `authorship` port with the other services ports.
  - [x] Pass the first revision's registrant to the port on archive, restore and tombstone; a refusal is `denied`.
  - [x] Return `states` aligned with listed records, each carrying the shared archive state.
  - [ ] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-ca3b` + `make lint-cluster-mesh ENV=test-ca3b`
    - [ ] **API tests**
      - [ ] New `packages/cluster-mesh/tests/comments-authorship.spec.ts` GREEN.
      - [ ] Existing comments suite: `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-comments-test API_PORT=9071 UI_PORT=5271 MAILDEV_UI_PORT=1171 ENV=test-ca3b`.
- [ ] **Lot 3 — Release 0.29.0**
  - [x] Check `git log origin/main -- packages/cluster-mesh/package.json` before the bump: main at 0.28.4, npm latest 0.28.4, 0.29.0 free.
  - [x] Bump `@sentropic/cluster-mesh` to 0.29.0 with a CHANGELOG entry and the BR-CA3B-EX1 version lines.
  - [ ] Run `packages/cluster-mesh/tests/modules/registry.spec.ts` through `make test-cluster-mesh SCOPE=tests/modules/registry.spec.ts ENV=test-ca3b`.
- [ ] **Lot 4 — Final validation**
  - [ ] Typecheck & lint.
  - [ ] Push and open the PR with `BRANCH.md` as body.
