# Feature: Pages PR 03 — M0 evidence and atomic M1 relocation

## Objective
- [x] Relocate sentropic-apps `apps/pages` byte-identically into `packages/pages` (milestone M1), wire it into the root workspace, make targets and a static `validate-pages` CI lane.

## Scope / Guardrails
- [x] Scope limited to `packages/pages/**`, its root wiring, the M0 probes and the CI inventories that must list the new package.
- [x] No migration in `api/drizzle/*.sql`.
- [x] Make-only workflow, ports `API_PORT=9621 UI_PORT=5921 MAILDEV_UI_PORT=1621`, `ENV=test-pages-m1` passed last.
- [x] Relocated files stay byte-identical to the source commit; `package.json`, `package-lock.json` and `Makefile` are wiring-adapted.
- [x] Source commit: sentropic-apps `176512a` at relocation, re-synced to `0e48404` and `f105a3a` (182/182 relocated files match by SHA-256).
- [x] PR 04 items stay deferred: equivalence guard test, workspace and jose topology lane, disposable-DB lane, workspace-artifacts topology.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/**`
  - `probes/pages-m0/**`
  - `package-lock.json`
  - `scripts/ci/api-tool-deps-key.mjs`
  - `scripts/ci/api-tool-deps-key.test.mjs`
  - `scripts/ci/ci-expected-results.test.mjs`
  - `scripts/ci/ci-lockfile-installs.mjs`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/consumer-boundaries.json`
  - `scripts/ci/consumer-contracts.test.mjs`
  - `scripts/security/sca-gate.test.mjs`
  - `api/src/index.ts`
  - `api/src/services/identity/cm-invite-delivery.ts`
  - `api/tests/unit/invitations-delivery.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - [x] BR03-EX1 — `Makefile`: root `build-pages`, `typecheck-pages`, `lint-pages`, `test-pages`, `lock-pages` targets. Rationale: make-only rule, the package needs root gates. Impact: additive targets, no existing target changed. Rollback: delete the Pages target block.
  - [x] BR03-EX2 — `.github/workflows/ci.yml`: `pages` change filter, `validate-pages` job, `ci-gate` need. Rationale: the package had no CI member (PR 04 fold allowed by the split ruling). Impact: one static lane. Rollback: delete the filter, job and need.
  - [x] BR03-EX3 — `docker-compose.test.yml`, `api/src/index.ts`, `api/src/services/identity/cm-invite-delivery.ts`, `api/tests/unit/invitations-delivery.test.ts`: suppress background invitation delivery sweep in the test API stack via `INVITE_DELIVERY_AUTOSTART=false` (same pattern as `OUTBOX_DISPATCHER_AUTOSTART`). Rationale: CI run 50581210082 `test-api-unit-integration (endpoints, 6)` failed `invitations-settlement.test.ts:141` (`declined` vs `granted`) because `api-1` runs `NODE_ENV=development` without test-local `INVITE_PRODUCT_BINDINGS_JSON` and its 30s tick declined queued test rows. Impact: test stack only; prod/dev keep autostart enabled. Rollback: revert the commit.

## Feedback Loop
- [x] attention: sentropic-apps PR #113 (`f105a3a`) is merged and re-synced here; PRs #114 and #115 (open on 2026-12-19) are not in this PR and relayed to the sentropic conductor for stp-apps.
- [x] acknowledge: `@sentropic/oauth-verify` 0.1.1 is on npm (registry check 2026-12-19).
- [x] acknowledge: origin/main merged PR #1281 (`6a8603b3b`, `feat/remote-node-enrollment-site`) whose `BRANCH.md` remained on `main`; this branch keeps PR 03's `BRANCH.md` and records the #1281 merge below (its `BR1281-EX1` fixture pin is already on `main`).
- [x] acknowledge: origin/main merged PR #1295 (`c07303894`, `ci/merge-queue-trigger`) whose `BRANCH.md` remained on `main`; this branch keeps PR 03's `BRANCH.md` and records the #1295 merge below (all `merge_group` changes in `.github/workflows/ci.yml` and `scripts/ci/**` are preserved).

## AI Flaky tests
- [x] None. No AI path is touched.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one builder, one atomic relocation, one test cycle.

## UAT Management (in orchestration context)
- [x] No UAT: inert relocation, no deployment wired.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Branch, ports and `ENV=test-pages-m1` confirmed.
  - [x] Scope and exceptions declared.
- [x] **Lot 1 — M0 evidence and M1 relocation**
  - [x] M0 probes under `probes/pages-m0/`.
  - [x] Byte-identical relocation of sentropic-apps@176512a `apps/pages`.
  - [x] Package metadata, standalone lock, root workspace lock.
  - [x] Root make targets and the M1c test runner.
  - [x] Boundary, SCA and lock-install inventories list the package.
  - [x] Static `validate-pages` CI lane.
- [x] **Lot 2 — Merge-ready**
  - [x] Merge origin/main, keep both `pages` and `remote` inventories.
  - [x] Re-sync 30 relocated files to sentropic-apps@0e48404, pin artifacts 0.2.34.
  - [x] Re-sync 3 relocated files to sentropic-apps@f105a3a (#113) and update README equivalence notes.
  - [x] Merge origin/main (`6a8603b3b`, including PR #1281 `feat/remote-node-enrollment-site`) and preserve both intents.
  - [x] Fix `endpoints, 6` invite delivery race with `INVITE_DELIVERY_AUTOSTART=false` and unit test.
  - [x] Merge origin/main (`c07303894`, including PR #1295 `ci/merge-queue-trigger`) and preserve both intents.
  - [x] Lot gate: `make build-pages typecheck-pages lint-pages test-pages ENV=test-pages-m1` (48 files: 309 passed, 0 failed, 23 skipped; `v0-server` with local `PAGES_TEST_APPARMOR=unconfined`).
  - [ ] PR CI green.
