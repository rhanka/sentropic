# Feature: Centre Remote’s empty state and shorten action labels

## Objective
- [x] Align the Remote empty-state title, message and action at desktop and phone widths.
- [x] Shorten the specified French and English actions in editable Remote, Pages and Auth surfaces.

## Scope / Guardrails
- [x] Isolated worktree `tmp/short-buttons` based on `origin/main`.
- [x] Containerized tests in `test-short-buttons` and `e2e-short-buttons`.
- [x] Draft pull request only.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/**`
  - `packages/site-header/src/**`
  - `packages/pages/shell/svelte/src/**`
  - `packages/pages/tests/**`
  - `packages/auth-ui/src/**`
  - `packages/auth-ui/tests/**`
  - `packages/auth-ui/package.json`
  - `apps/auth-idp/web/src/**`
  - `apps/auth-idp/web/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `apps/auth-idp/screen-smoke.ts`
  - `apps/auth-idp/smoke/auth-words-screens.ts`
  - `e2e/tests/**`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `packages/pages/shell/svelte/src/selection/**`
  - `**/core/src/review/anchor.ts`
  - `**/reader-comments.ts`
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] BR01-EX1 — Align the selected Cluster Mesh fixture with the unpublished Auth UI patch for CI. Impact: fixture pins only. Rollback: revert the fixture changes with the Auth UI patch bump.

## Feedback Loop
- [x] Pages selection labels are deferred to the owning branch.

## AI Flaky tests
- [x] No AI-dependent tests in the focused suites.

## Orchestration Mode (AI-selected)
- [x] Single branch for a coordinated UI correction.

## UAT Management (in orchestration context)
- [x] Verify the built Remote page in Chromium at 1280 px and 390 px.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the worktree and identify the label owners.
- [x] **Lot 1 — Remote**
  - [x] Centre the empty state and shorten the phone and session actions.
  - [x] Check `phone-share.browser.ts`, `phone.browser.ts`, and the terminal and chat control suites.
- [x] **Lot 2 — Pages**
  - [x] Shorten publication, sharing, outbox and read-access actions.
  - [x] Check the affected publication, reader and sharing browser suites.
- [x] **Lot 3 — Auth**
  - [x] Update the Auth presets and IdP actions.
  - [x] Update the matching Auth browser selectors.
  - [x] Run `make test-auth-ui` and check the Auth browser assertions.
- [x] **Follow-up — Remaining action labels**
  - [x] Keep the complete accessible names and the stop and recovery instructions.
  - [x] Shorten Pages actions and group comment export formats on desktop and mobile.
  - [x] Shorten the remaining Auth actions in both presets.
- [x] **Lot 4 — Final validation**
  - [x] Verify scope and open a draft pull request.
