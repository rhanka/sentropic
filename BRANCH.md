# Feature: Generic instance host

## Objective
- [x] Serve configured local modules through one shared mesh generation.

## Scope / Guardrails
- [x] Keep sign-in external and refuse isolated workers until approved.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `apps/instance/**`
  - [x] `api/Dockerfile`
  - [x] `scripts/ci/**`
  - [x] `scripts/instance/**`
  - [x] `packages/pages/**`
  - [x] `packages/remote/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.github/workflows/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `Makefile`
  - [x] `.github/workflows/ci.yml`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] BR-INST-EX1 — Allow `Makefile` and `.github/workflows/ci.yml` to hash host inputs and run the instance checks in existing jobs. Impact: API tag and validation time, no added publication. Rollback: revert both changes together.
- [x] BR-INST-EX2 — Run the Remote and Pages checks as members of the existing CI jobs and remove their own jobs and images. Impact: shorter pull request checks, one published server image. Rollback: revert the CI commits together.

## AI Flaky tests
- [x] Use local fake modules and real sockets.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — Keep changes uncommitted for integration.

## UAT Management (in orchestration context)
- [x] Exercise public dispatch, private health, abort and shutdown with Node 24.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and configuration**
  - [x] Check the branch and cover the closed configuration in `apps/instance/instance.test.ts`.
- [x] **Lot 1 — Runtime**
  - [x] Verify HTTP and upgrade dispatch in `apps/instance/instance.test.ts`.
  - [x] Verify startup, import boundaries and SIGTERM in `apps/instance/main.test.ts`.
- [x] **Lot 2 — Image policy**
  - [x] Run `scripts/ci/no-product-image.test.mjs` and identify active publishers.
