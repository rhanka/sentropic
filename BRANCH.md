# Feature: Compact Pages list

## Objective
- [x] Ship the compact Pages list approved on 29 December, with direct opening, row actions, and dialog-based publishing.

## Scope / Guardrails
- [x] Worktree `tmp/worktrees/pages-any`, branch `feat/pages-compact-list` from `origin/main`.
- [x] Local delivery with no push or merge.
- [x] Dedicated `ENV=test-pages-compact` and `ENV=e2e-pages-compact`, with serialized checks in the design system lane.
- [x] Pages is a private package using the installed design system 0.75.1.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/shell/**`
  - `packages/pages/tests/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/workflows/**`
  - `api/**`
  - `packages/pages/server/**`
  - `packages/cluster-mesh/**`
  - `scripts/ci/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - None.
- **Exception process**:
  - Declare a BRxx-EXn exception in the feedback loop with reason, impact and rollback before changing scope.

## Feedback Loop

## AI Flaky tests
- [x] No AI tests in the change.

## Orchestration Mode (AI-selected)
- [x] Single branch with one final validation cycle.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify clean worktree and check branch with the host harness.
  - [x] Read scope rules and approved mockup.
- [x] **Lot 1 — Compact page list**
  - [x] Render linked title and publication date, with an unpublished state.
  - [x] Style the compact rows, action targets, confirmation, and narrow-screen text.
  - [x] Add responsive row actions, copy feedback, deletion confirmation, and admin tabs.
  - [x] Localize publishing and managed-access errors and dates in French and English.
  - [x] Move the existing publishing form into a dialog and keep all upload paths.
- [x] **Lot 2 — Final validation**
  - [x] Update the existing integration fixtures and verify linked and unpublished rows.
  - [x] Cover clipboard feedback, deletion, publishing, and permissions in `tests/page-list.test.ts`.
  - [x] Run svelte-check, Pages tests and the shell build in sequence.
  - [x] Exercise the built shell in Chromium at 360, 390 and 1440 px in both languages and themes.
  - [x] Compare captures with the frozen mockup and record results in the lane report.
  - [x] Resolve the review findings and verify keyboard focus at 390 and 1440 px and the separate-files upload journey on PostgreSQL.
