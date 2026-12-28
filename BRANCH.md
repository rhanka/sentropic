# Fix: Production render of the shared server

## Objective
- [x] Let the shared server renderer produce a real production release.

## Scope / Guardrails
- [x] Rendering only. No cluster access, image change or package publication.
- [x] Refuse example values outside a rehearsal in every tier.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `apps/instance/deploy/**`
  - [x] `apps/instance/examples/**`
  - [x] `apps/instance/products.test.ts`
  - [x] `apps/instance/relay.ts`
  - [x] `apps/instance/relay.test.ts`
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
- [x] **Lot 2 — Limits within the current quota**
  - [x] Keep Remote at its current 500m and 256 MiB, and give Pages 300m and 576 MiB (200m and 512 MiB today).
  - [ ] Verify one 64 MiB upload with readers in preproduction before the production release.
- [x] **Lot 3 — Fast answers through the relay**
  - [x] Send a request without a body in one write. A second, empty write failed when the worker had already closed, and lost its answer.
- [ ] **Lot 4 — Early answers to uploads**
  - [x] Deliver the worker's whole answer when it refuses an upload and closes before the last write.
  - [x] Send no request twice and keep every timeout, slot, cancellation and drain rule.
  - [x] Measure 28,000 uploads and requests: 2,378 lost answers before, none after.
  - [ ] Merge with every GitHub check green.
