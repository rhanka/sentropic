# Feature: Comments lifecycle authorship follow-ups (CA3c)

## Objective
- [ ] Close the three CA3b review findings on comments lifecycle authorship: replay must honor the actor, restore must see the shared archive it would undo, and the listed-state walk must be bounded.

## Scope / Guardrails
- [x] Work in `tmp/ca3c` on `fix/comments-ca3c-authorship-followups` with Make targets and `ENV=test-ca3c` last.
- [x] Ports `API_PORT=9073 UI_PORT=5273 MAILDEV_UI_PORT=1173`; never `ENV=dev`; never `make clean-all`; never write or execute under `/tmp`.
- [x] `@sentropic/comments` stays unchanged. CA3a (revision authorship), removal and host policy stay out of scope.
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
  - `packages/cluster-mesh/src/modules/catalog.ts` (BR-CA3C-EX1)
  - `packages/cluster-mesh/tests/modules/registry.spec.ts` (BR-CA3C-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (BR-CA3C-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BR-CA3C-EX1)
  - `package-lock.json` (BR-CA3C-EX1)
  - `api/package-lock.json` (BR-CA3C-EX1)
  - `ui/package-lock.json` (BR-CA3C-EX1)
- **Exception process**:
  - [ ] BR-CA3C-EX1 — `attention`: the release bump required by the brief touches the selected packaging fixture tarball pin and the three workspace lock version lines, plus the self-qualified comments leaf range and its refusal witness if the minor changes, exactly as `0594d3e177` did for 0.29.0. Impact: version strings only, no behavior. Rollback: revert the release commit.

## Feedback Loop
- [ ] `attention`: the tombstone-derived purge intent is created inside the tombstone command, so it is never a caller-supplied lifecycle request; authorship cannot be asked about it and the replay actor check must not consider it a caller action.
  - `acknowledge`: recorded in the 0.29.4 CHANGELOG entry.

## AI Flaky tests
- [x] No AI tests in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** — one module's three coupled fixes and one release.
- Rationale: one command path, one port call, one listing walk.

## UAT Management (in orchestration context)
- [x] No UI surface: route-level tests are the acceptance.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `fix/comments-ca3c-authorship-followups` on `origin/main` 4a7ce069a2.
  - [x] Re-read `lifecycle.ts`, `authorship.ts`, `read-command.ts` and the CA3b spec.
  - [ ] Scoped run: `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=comments-authorship API_PORT=9073 UI_PORT=5273 MAILDEV_UI_PORT=1173 ENV=test-ca3c`.
- [ ] **Lot 1 — Replay honors the actor**
  - [ ] RED: B replays A's exact archive body under A's idempotency key, expect 403.
  - [ ] GREEN: on replay, read the stored lifecycle event under `resultHash` and compare its actor with the caller; a mismatch takes the fresh-command refusal.
- [ ] **Lot 2 — Restore sees the shared archive**
  - [ ] RED: A shared-archives, B personal-archives, B restores; a personal-only policy must refuse.
  - [ ] GREEN: pass the head archive kind and the actor of that archive to the port.
- [ ] **Lot 3 — Bounded listed state**
  - [ ] RED: N stacked personal archives exceed the bound.
  - [ ] GREEN: refuse an already-archived object with the same kind, and bound the walk with a fail-closed state.
- [ ] **Lot 4 — Spec coverage and docs**
  - [ ] Extend `comments-authorship.spec.ts`: tombstone, personal archive, comment and annotation objects, cross-actor replay, purge-intent exclusion.
  - [ ] Document the purge-intent exclusion in the CHANGELOG.
- [ ] **Lot 5 — Release bump**
  - [ ] Check `git log origin/main -- packages/cluster-mesh/package.json` and `npm view @sentropic/cluster-mesh version` before the bump.
  - [ ] Bump `@sentropic/cluster-mesh` with a CHANGELOG entry and the BR-CA3C-EX1 version lines.
- [ ] **Lot 6 — Final validation**
  - [ ] `make typecheck-cluster-mesh ENV=test-ca3c` + `make lint-cluster-mesh ENV=test-ca3c`
  - [ ] New and extended `comments-authorship.spec.ts` GREEN.
  - [ ] Existing comments suite: `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-comments-test API_PORT=9073 UI_PORT=5273 MAILDEV_UI_PORT=1173 ENV=test-ca3c`.
  - [ ] Push and open the PR with `BRANCH.md` as body.
