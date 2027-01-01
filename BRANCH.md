# Feature: Mistral sign-out and sign-in feedback in stp

## Objective
- [x] Scope a confirmed local sign-out and actionable sign-in feedback.

## Scope / Guardrails
- [x] Use the stp-engines worktree and GitHub CI for tests.
- [x] Defer F1, F4 and F7 as directed.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `Makefile`
  - `.github/workflows/ci.yml`
  - `packages/remote/package.json`
  - `packages/cluster-mesh/**`
  - `packages/llm-mesh/**`
  - `packages/llm-gateway/**`
  - `api/tests/unit/gateway-package-version.test.ts`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `package-lock.json`
  - `api/package-lock.json`
  - `ui/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - Declare reason, impact and rollback in Feedback Loop before changes.

## Feedback Loop
- [x] BRSTP-EX1 permits the Makefile qualification peer pins and a lock target for manifest version changes. Revert both with the train pins.
- [x] BRSTP-EX2 updates the CI post-publication qualification pins for the new release tuple. Revert the workflow pins with the train versions.

## AI Flaky tests
- [ ] Record any CI failure requiring review.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single integrated CI cycle).

## UAT Management (in orchestration context)
- [ ] Verify live Mistral sign-in, failed approval and confirmed sign-out in a terminal.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify PR 1475 merged and branch from origin/main.
- [x] **Lot 1 — Mistral enrollment requests**
  - [x] Cover request time limits and redirect refusal in `packages/llm-mesh/tests/enrollment/mistral-vibe.test.ts`.
- [x] **Lot 2 — Sign-in and sign-out**
  - [x] Cover command confirmation, save reconciliation and localized messages in `packages/cluster-mesh/tests/workstation/agent-terminal/terminal/login.spec.ts`.
  - [x] Cover account expiry, busy and removal over the socket in `packages/cluster-mesh/tests/workstation/agent-terminal/models/service.spec.ts`.
- [ ] **Lot 3 — Final validation**
  - [x] Check syntax, scope and package pins.
  - [ ] Create a draft PR and verify CI.
