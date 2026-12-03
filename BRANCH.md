# Feature: Repair the artifacts browser upload page

## Objective

- [x] Make the self-contained upload page execute under its own CSP.

## Scope / Guardrails

- [x] Worktree `tmp/artifacts-upload-csp` uses `ENV=test-artifacts-upload-csp`.
- [x] Run test and release checks through Make, with ENV last.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/artifacts/**`
  - `package-lock.json`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.github/**`
  - `.track/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:

## Feedback Loop

## AI Flaky tests

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for the package fix and regression checks.

## UAT Management (in orchestration context)

- [x] Verify exchange, PUT, commit and list in Chromium with mocked endpoints.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the isolated worktree and inspect the immo renderer call.
- [x] **Lot 1 — Upload page and CSP**
  - [x] Reproduce both defects in `packages/artifacts/tests/upload-page-render.test.ts`.
  - [x] Repair the syntax and match the inline scripts and style to the CSP.
  - [x] Verify the published version, bump the workspace versions and document host compatibility.
- [ ] **Lot 2 — Final validation**
  - [ ] Run scope, artifacts tests, typecheck, lint and pack.
  - [ ] Push the branch and open the PR.
  - [ ] Remove BRANCH.md at merge-prep after CI and UAT.
