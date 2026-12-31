# Feature: Page language and detached header

## Objective
- [x] Let published pages declare a detached header and synchronize French and English with the reader.

## Scope / Guardrails
- [x] Work in `tmp/phone-questions` on `feat/pages-language-header`.
- [x] Run browser suites on GitHub in `ENV=test-ci-pages-frame`.
- [x] Keep the PR in draft with the `merge-train` label and at most four pushes.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/core/src/header-contract.ts`
  - `packages/pages/shell/svelte/src/App.svelte`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/shell/svelte/src/reader-header*.ts`
  - `packages/pages/shell/svelte/src/reader-locale.ts`
  - `packages/pages/tests/reader-header.test.ts`
  - `packages/pages/tests/reader-locale.test.ts`
  - `packages/pages/tests/artifact-frame.test.ts`
  - `packages/pages/Makefile`
  - `packages/pages/README.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [x] BR01-EX1 permits `.github/workflows/ci.yml` to pass a screenshot directory to the existing reader-frame job and upload the PNGs. Revert the upload step and directory flag to roll back.

## AI Flaky tests
- [x] No provider-backed tests in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single implementation branch and CI cycle).

## UAT Management (in orchestration context)
- [ ] Qualify the 390 px and 1440 px reader in GitHub Chromium with light appearance in French and English.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm the worktree branch through Harness and read the build order and repository rules.
  - [x] Locate the Pages browser matrix and the package bump gate.
- [x] **Lot 1 — Detached header**
  - [x] Extend the frame greeting and preserve stored choice, required header and shortcut tip behavior.
  - [x] Cover accepted greeting shapes and account-scoped choice in `reader-header.test.ts`.
- [x] **Lot 2 — Reader language**
  - [x] Synchronize the mounted frame and the browser-local language preference.
  - [x] Cover message validation and traffic bounds in `reader-locale.test.ts`.
- [x] **Lot 3 — Browser qualification and author guide**
  - [x] Cover default, reload, account, consent, release change, language and message validation in `artifact-frame.test.ts`.
  - [x] Exercise the legacy greeting explicitly in the page-only compatibility case.
  - [x] Configure the Pages reader-frame CI job to upload `header-language-screenshots`.
  - [x] Verify the shared CI graph and Remote workflow contract.
  - [x] Document the declaration and locale messages in `packages/pages/README.md`.
- [ ] **Lot 4 — Final validation**
  - [ ] Check scope and run the Pages gates in draft PR CI.
  - [ ] Verify screenshots and report the results.
