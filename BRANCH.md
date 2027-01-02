# Feature: Faster and resilient Pages comment listing

## Objective
- [x] Load a page's comment threads in bounded batches and show available comments when some reads fail.

## Scope / Guardrails
- [x] Use the isolated `tmp/pages-comment-list` worktree and Docker-backed Make targets on an isolated test environment.
- [x] Keep the Pages v1 route wiring unchanged and use synthetic data only.
- [x] Submit a draft PR against main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/server/comments/bulk-read.ts`
  - `packages/pages/shell/svelte/src/reader-comments.ts`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/tests/comments-bulk-read.test.ts`
  - `packages/pages/tests/comments-approve.test.ts`
  - `packages/pages/tests/comments-config.test.ts`
  - `packages/pages/tests/comments-listings.test.ts`
  - `packages/pages/tests/kept-comments-browser.test.ts`
  - `packages/pages/tests/reader-comments-late.test.ts`
  - `packages/pages/tests/reader-comments-wait.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/shell/svelte/src/selection/**`
  - `packages/pages/core/src/review/anchor.ts`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback in Feedback Loop before touching conditional paths.

## Feedback Loop

## AI Flaky tests
- [x] The Pages test scope uses local fixtures and synthetic comments.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch**

## UAT Management (in orchestration context)
- [x] Confirm that the reader shows the available rows and offers a retry that restores missing rows.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the isolated branch and scope with Harness.
- [ ] **Lot 1 — Bounded bulk transport**
  - [x] Serve paged bulk reads through the existing Pages read authority and gate.
  - [x] Include thread state and its lifecycle head, with continuations for long histories.
  - [x] Compare bulk and individual thread results and verify the page/account boundary in `comments-bulk-read.test.ts`.
- [ ] **Lot 2 — Reader and partial failures**
  - [x] Read bulk pages with legacy compatibility and show an inline retry for partial results.
  - [x] Verify the 100-thread request count and pagination with `comments-bulk-read.test.ts`.
  - [x] Exercise partial failure and retry in `reader-comments-late.test.ts`.
  - [x] Count bulk relists in the existing kept-comments receipt test.
- [ ] **Lot 3 — Final validation**
  - [x] Exercise approval reloads through the bulk endpoint and verify that legacy and frozen v0 retain their comment read contract.
  - [ ] Run Pages typecheck, lint, and Pages tests including PostgreSQL coverage.
  - [ ] Open the draft PR and record CI status.
