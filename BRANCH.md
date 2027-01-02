# Feature: Show Pages comment threads as each page arrives

## Objective
- [x] Display available threads while the remaining pages load, with a retry after a partial failure.
- [x] Keep confirmed writes visible and keep thread numbers when the first message is deleted.

## Scope / Guardrails
- [x] Work in `tmp/pages-comment-progressive` on `fix/pages-comments-progressive` from `origin/main`.
- [x] Use Docker-backed Make targets with `ENV=test-pages-comment-progressive` last.
- [x] Reserve database and browser tests for CI. Keep the PR in draft.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/server/comments/assemble.ts`
  - `packages/pages/server/comments/bulk-read.ts`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/shell/svelte/build.mjs`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/shell/svelte/src/reader-comments.ts`
  - `packages/pages/shell/svelte/src/reader-thread-numbers.ts`
  - `packages/pages/tests/comments-bulk-read.test.ts`
  - `packages/pages/tests/reader-comments-progressive.test.ts`
  - `packages/pages/tests/reader-comments-late.test.ts`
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
- [x] Preserve creation order within each bulk page using the thread registration time after CI caught a swapped MCP pin.
- [x] Compute chronological ranks across the completed listing and suppress numbers throughout partial loads and failures.

## AI Flaky tests
- [x] Work covers deterministic comments fixtures.

## Orchestration Mode (AI-selected)
- [x] Single isolated branch for the Pages comments reader.

## UAT Management (in orchestration context)
- [ ] Verify progressive loading and deletion using synthetic Pages fixtures in CI.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch with harness and trace both symptoms against main and its parent.
- [x] **Lot 1 — Progressive listing**
  - [x] Return the authorized annotation alongside each thread head so resource cursors can be rendered independently.
  - [x] Reuse the existing assembler, keep available rows through a failed continuation, and reconcile confirmed writes.
  - [x] Cover delayed pages, partial failures, retry, and concurrent writes in `reader-comments-progressive.test.ts`.
- [x] **Lot 2 — Stable thread numbers**
  - [x] Assign a number per thread for the reader view and use it in both the panel and pins.
  - [x] Add CI browser coverage for partial results and stable numbering after deleting the first message in `reader-comments-late.test.ts`.
- [ ] **Lot 3 — Final validation**
  - [x] Run Pages typecheck, lint, and source unit tests.
  - [ ] Open a draft PR from this plan and verify GitHub Actions, including the Pages browser and database gates.
