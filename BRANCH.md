# Feature: Public access data for Pages

## Objective

- [x] Supply authorized page lists and the sharing dialog with public visibility data.

## Scope / Guardrails

- [x] Work in `tmp/public-access-ui` on `feat/public-access-ui`.
- [x] Deliver the design and report in the handoff directory.
- [x] Preserve existing visibility decisions and the confirmation flow.
- [x] Reserve screen changes for the approved mockup.
- [x] Use named staging and Make commits under 150 changed lines.
- [x] Leave runtime validation to GitHub Actions for this handoff.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/core/src/ports/pages.ts`
  - `packages/pages/server/app.ts`
  - `packages/pages/server/router.ts`
  - `packages/pages/server/v1/artifact-routes.ts`
  - `packages/pages/server/v1/artifacts.ts`
  - `packages/pages/server/v1/moderation.ts`
  - `packages/pages/server/v1/public-pages.ts`
  - `packages/pages/server/v1/visibility-page.ts`
  - `packages/pages/tests/public-access-data.test.ts`
  - `packages/pages/tests/public-versions.test.ts`
  - `packages/pages/tests/visibility-page.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/shell/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/pages/server/v1/migrations/**`
  - `.github/workflows/**`
- **Exception process**:
  - Declare a BRxx-EXn exception in the feedback loop with reason, impact and rollback before changing scope.

## Feedback Loop

- [ ] Confirm the Design System mockup before screen implementation.

## AI Flaky tests

- [x] This lot adds deterministic HTTP and database coverage.

## Orchestration Mode (AI-selected)

- [x] Single branch with one final validation cycle.

## UAT Management (in orchestration context)

- [ ] Validate the screens during the subsequent UI lot.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and design**
  - [x] Verify the isolated branch using the host harness and read the requirements.
  - [x] Write the one-page public access design.
- [x] **Lot 1 — Server data**
  - [x] Read visibility with owned and admin list rows and preserve list membership.
  - [x] Include public state for named shares in the Artifacts list.
  - [x] Add owner-only opening eligibility to the existing visibility data.
  - [x] Cover page states, named sharing and opening quota in `packages/pages/tests/public-access-data.test.ts`.
  - [x] Cover suspension in `packages/pages/tests/public-versions.test.ts` and the visibility JSON response in `packages/pages/tests/visibility-page.test.ts`.
- [ ] **Lot 2 — Validation**
  - [x] Verify the branch scope and patch whitespace locally.
  - [x] Record the response contract and open validation in the handoff report.
  - [ ] Run the Pages typecheck and PostgreSQL suite in GitHub Actions.
