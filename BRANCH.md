# Fix: Production render of the shared server

## Objective
- [x] Let the shared server renderer produce a real production release.

## Scope / Guardrails
- [x] Rendering only. No cluster access, image change or package publication.
- [x] Refuse example values outside a rehearsal in every tier.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `apps/instance/deploy/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] None.

## Feedback Loop
- [x] No exception requested.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [x] No screen changes. Production keeps its own owner approval.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Production tier**
  - [x] Accept `--tier prod` without `--rehearsal`.
  - [x] Cover the production clock bound, example values and the rehearsal.
