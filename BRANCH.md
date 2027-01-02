# Feature: Centre Remote’s empty state and shorten action labels

## Objective
- [ ] Align the Remote empty-state title, message and action at desktop and phone widths.
- [ ] Shorten the specified French and English actions across Remote, Pages and Auth.

## Scope / Guardrails
- [x] Isolated worktree `tmp/short-buttons` based on `origin/main`.
- [x] Containerized tests in `test-short-buttons` and `e2e-short-buttons`.
- [x] Draft pull request only.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/**`
  - `packages/pages/shell/svelte/src/**`
  - `packages/pages/tests/**`
  - `packages/auth-ui/src/**`
  - `packages/auth-ui/tests/**`
  - `packages/auth-ui/package.json`
  - `apps/auth-idp/web/src/**`
  - `apps/auth-idp/web/package-lock.json`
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
  - [x] No scope exceptions.

## Feedback Loop
- [ ] Pages selection labels are deferred to the owning branch.

## AI Flaky tests
- [x] No AI-dependent tests in the focused suites.

## Orchestration Mode (AI-selected)
- [x] Single branch for a coordinated UI correction.

## UAT Management (in orchestration context)
- [ ] Verify the built Remote page in Chromium at 1280 px and 390 px.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the worktree and identify the label owners.
- [ ] **Lot 1 — Remote**
  - [x] Centre the empty state and shorten the phone and session actions.
  - [ ] Check `phone-share.browser.ts`, `phone.browser.ts`, and the terminal and chat control suites.
- [ ] **Lot 2 — Pages**
  - [x] Shorten publication, sharing, outbox and read-access actions.
  - [ ] Check the affected publication, reader and sharing browser suites.
- [ ] **Lot 3 — Auth**
  - [x] Update the Auth presets and IdP actions.
  - [x] Update the matching Auth browser selectors.
  - [ ] Run `make test-auth-ui` and check the Auth browser assertions.
- [ ] **Lot 4 — Final validation**
  - [ ] Verify scope and open a draft pull request.
