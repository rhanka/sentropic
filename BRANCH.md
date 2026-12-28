# Feature: Repository chat-ui in the server image

## Objective
- [x] Build the Remote chat pane from this repository in the server image, without an npm release first.

## Scope / Guardrails
- [x] Keep the current chat-ui version and its reviewed digest until the new Remote screen is merged here.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `api/Dockerfile`
  - [x] `.dockerignore`
  - [x] `scripts/ci/**`
  - [x] `scripts/test-api-image-canonical.sh`
  - [x] `packages/remote/**`
  - [x] `packages/chat-ui/**`
  - [x] `api/tests/api/cluster-mesh-migration.test.ts`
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
- [x] BR-CUI-EX1 — Allow `Makefile` to hash chat-ui in the API tag and share its build script. Impact: a chat-ui change rebuilds the server image. Rollback: revert with the Dockerfile change.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — The Remote screen branch is merged here once final.

## UAT Management (in orchestration context)
- [ ] Check the new Remote screen on phone and desktop in preproduction.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Reproduce the published pane from the repository, byte for byte.
- [ ] **Lot 1 — Image**
  - [x] Pass static, DAG, filter and wiring checks.
  - [ ] Pass the real image build and its checks on GitHub.
  - [x] Keep the recorded release receipt when a later attempt re-runs a job.
  - [x] Give the cluster mesh migration test its own database.
- [ ] **Lot 2 — Remote screen**
  - [ ] Merge the final Remote screen branch.
