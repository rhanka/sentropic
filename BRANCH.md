# Fix: CI coverage for private package files

## Objective
- [x] Classify private library files using manifest and validation evidence.

## Scope / Guardrails
- [x] Keep changes local in the `tmp/phone-questions` worktree and reserve test execution for the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `scripts/ci/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `Makefile`
  - [x] `.github/workflows/ci.yml`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] `acknowledge` BR83-EX5 — The conductor approved `--no-renames` in the verifier recipe and both package-bump workflow diffs.
  - [x] Reason — Git rename detection hides the source path from name-only diffs.
  - [x] Impact — All three changed-path lists include the source and destination.
  - [x] Rollback — Remove the three `--no-renames` flags together.

## AI Flaky tests
- [x] Scope covers deterministic CI fixtures.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — One integrated CI correction in the existing worktree.

## UAT Management (in orchestration context)
- [x] Validate through CI fixtures for the verifier and workflow gates.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Check the Pages manifest on `origin/main`, capture PR #1388's files and verify the review findings.
- [x] **Lot 1 — Classifier and consumer selection**
  - [x] Require ownership evidence and preserve existing file areas in `scripts/ci/compatibility-classifier.test.mjs`.
  - [x] Cover joint validation under full selection in `scripts/ci/consumer-contracts.test.mjs`.
  - [x] Exercise the verifier on a Pages layout file in `scripts/ci/publishable-ci-wiring.test.mjs`.
  - [x] Run the classifier, consumer-contract and workflow wiring Make targets in the report.
- [ ] **Lot 2 — Changed paths**
  - [x] Cover a Comments-to-Pages rename in `scripts/ci/ci-affected-set-git.test.mjs`.
  - [ ] Run the affected-set Git fixture step in the CI `changes` job.
