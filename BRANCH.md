# Feature: keeps the passage of a link through the sign-in and links between pages

## Objective
- [x] Keeps the passage of a link through the sign-in.
- [x] Links between pages.

## Scope / Guardrails
- [x] Use the isolated `tmp/comment-follow` worktree and leave local screenshots unstaged.
- [x] Use the host harness scope target with `ENV=test-ci10-b`.
- [x] Run browser and database checks in GitHub Actions with isolated test resources.
- [x] Use a draft pull request and leave merging to the owner.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/core/src/ports/pages.ts`
  - [x] `packages/pages/server/**`
  - [x] `packages/pages/shell/svelte/src/**`
  - [x] `packages/pages/tests/**`
  - [x] `packages/pages/Makefile`
  - [x] `packages/pages/deploy/v1/k8s/base/ingress.yaml`
  - [x] `packages/remote/tests/repository/ci-workflow.repo-test.ts`
  - [x] `scripts/ci/ci-dag.test.mjs`
  - [x] `scripts/ci/ci-unit-graph.test.mjs`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before touching a conditional path.

## Feedback Loop
- [x] BR1454-EX1 permits `.github/workflows/ci.yml` to collect links between pages screenshots from the existing Pages job. Impact is an opt-in output and upload. Roll back the output and upload together.

## Orchestration Mode (AI-selected)
- [x] Use one branch with separate S9 and S10 commits.

## Plan / Todo (lot-based)
- [x] **Lot 0** Confirm origin/main and check branch with harness.
- [x] **S9** Keeps the passage of a link through the sign-in.
  - [x] Update server and reader sign-in.
  - [x] Cover `reader-deep-link`, `public-serve-changes` and `public-pages-visitor`.
  - [x] Cover sign-in with a view query and the browser fallbacks.
- [ ] **S10** Links between pages.
  - [x] Check pull request 1454 and confirm the main base.
  - [x] Add the reader destination lookup on the site host.
  - [x] Include public-only destinations and sources in the lookup.
  - [x] Update the reader navigation flow.
  - [x] Cover `reader-cross-bundle`, `reader-navigation`, `reader-links` and `artifact-sharing-reader`.
  - [x] Cover links requested in a new tab, unavailable passages, and unsent drafts.
  - [x] Cover cancellation and visible actions at both screenshot widths.
  - [ ] Run the unchanged `v0-sharing` coverage on GitHub.
  - [x] Present the page-opening question in the Pages confirmation dialog, with the title and author on separate lines.
  - [x] Cover the dialog in the browser tests and configure captures at 390 and 1440 pixels in both themes.
  - [x] Align the two CI text checks with the Pages screenshot flag.
  - [ ] Verify the screenshot artifact.
- [x] Check syntax and run the local navigation and draft tests.
- [ ] **Final validation** Pages CI lanes.
