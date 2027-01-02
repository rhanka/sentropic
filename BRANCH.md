# Feature: Update Pages comments in place after confirmed writes

## Objective
- [x] Keep the current comment list after confirmed add, reply, edit, delete, close, and reopen actions.
- [x] Refresh after external writes and reconcile uncertain outcomes.

## Scope / Guardrails
- [x] Work in `tmp/pages-comment-write` on `fix/pages-comments-write-inplace` from `origin/main`.
- [x] Use Docker-backed Make targets and synthetic data with `ENV=test-pages-comment-write`.
- [x] Open a draft PR after local tests pass.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/server/comments/page-writes.ts`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/shell/svelte/src/App.svelte`
  - `packages/pages/shell/svelte/src/reader-comments.ts`
  - `packages/pages/shell/svelte/src/outbox.ts`
  - `packages/pages/tests/page-writes.test.ts`
  - `packages/pages/tests/reader-comments-late.test.ts`
  - `packages/pages/tests/comments-edit-delete.test.ts`
  - `packages/pages/tests/any-page-fallback.test.ts`
  - `packages/pages/tests/artifact-frame.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/shell/svelte/src/selection/**`
  - `packages/pages/core/src/review/anchor.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [ ] Record rationale, impact, and rollback in the feedback loop if an exception is needed.

## Feedback Loop
- [x] BR1499-EX1: Extend test scope to `artifact-frame.test.ts` so the draft retry case uses an unconfirmed close. Test fixture only. Roll back by reverting this exception and the fixture change together.
- [x] BR1499-EX2: Integrate PR #1498 and its existing bulk-read implementation and tests so partial results and retries work alongside in-place writes and the declared anchors from PR #1497. Roll back by reverting the PR #1498 merge.

## AI Flaky tests
- [x] No AI provider tests in this scope.

## Orchestration Mode (AI-selected)
- [x] Single isolated branch for one Pages fix.

## UAT Management (in orchestration context)
- [x] Verify the reader actions and cross-tab refresh with synthetic browser fixtures.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Create the worktree and check the branch with harness.
  - [x] Identify unconditional reloads and the page-wide write mark.
- [x] **Lot 1 — Apply confirmed writes locally**
  - [x] Apply edit, delete, and lifecycle changes and keep reconciliation for incomplete results.
  - [x] Scope the poll mark to writes from outside the reader.
- [ ] **Lot 2 — Regression coverage and draft PR**
  - [x] Verify add, reply, edit, delete, close, and external refresh in `comments-edit-delete.test.ts`.
  - [x] Verify missing confirmation, lost responses, and concurrent listings in `reader-comments-late.test.ts` and `any-page-fallback.test.ts`.
  - [x] Test per-reader write marks in `page-writes.test.ts`.
  - [x] Run related reader and outbox tests with `make test-pages` and `make -f packages/pages/Makefile test-pages-db`.
  - [x] Run `make typecheck-pages` and `make scope-check`.
  - [x] Run the full frame and comment suites after correcting the draft retry fixture.
  - [ ] Open a draft PR.
