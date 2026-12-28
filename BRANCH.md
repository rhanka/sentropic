# Test: Pages under its production limits

## Objective
- [x] Prove that Pages starts and serves in the shared server image with the limits of the production release.

## Scope / Guardrails
- [x] Read the limits from the production configuration. Change no product code.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `scripts/instance/**`
  - [x] `packages/pages/tests/fixtures/v0/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `Makefile`
  - [x] `.github/workflows/ci.yml`

## Feedback Loop
- [x] BR-LIM-EX1 — Allow one `Makefile` target and one step in the image guard job of `ci.yml`. Impact: the guard job runs one more test. Rollback: remove both.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [x] No screen changes.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Limits test**
  - [x] Publish two 64 MiB archives while 16 readers download slowly and one visitor reads a page.
  - [x] Pass on the built image: start 1.1 s, peak 405 of 576 MiB for Pages and 56 of 256 MiB for Remote, no restart.
