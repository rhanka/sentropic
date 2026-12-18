# feat(cluster-mesh): account-inventory service (h2a#1122 L3)

## Objective
- [x] Serve local V1 inventory for rhanka/h2a#1122 on top of #1264 and #1265.

## Scope / Guardrails
- [x] Keep private bindings in the caller and storage in llm-mesh. Use synthetic sources in test-acct-inv-l3.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/src/modules/contracts.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/account-inventory/index.ts`
  - `packages/cluster-mesh/src/loaders/account-inventory/index.ts`
  - `packages/cluster-mesh/tests/account-inventory.spec.ts`
  - `packages/cluster-mesh/tests/account-inventory.packed.mjs`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [x] Defer the cluster-mesh version bump and final catalog floor to integration with main.

## AI Flaky tests
- [x] No exceptions.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for L3.

## UAT Management
- [x] Exercise the packed loader with synthetic sources only. No CLI or network services.

## Plan / Todo (lot-based)
- [x] Capture four RED cases in `tests/account-inventory.spec.ts` and `tests/account-inventory.packed.mjs`.
- [x] Register the guarded leaf and reduce ordered results into local V1.
- [x] Check failure isolation, topology and exact output. Typecheck, test and verify the packed pair.
- [x] Align the integration and selected packaging fixtures with the packed llm-mesh 0.38.20 candidate.
- [x] Verify 120 changed production lines. Package tests passed on Node 24.16.0 with 3,330 passing, 382 skipped and 2 TODO. Both packed tests passed.
- [x] Use the synthetic Git protocol fixture for SQLite Q0. The Git binary path is unverified due to the gitExecutable and gitPath mismatch.
