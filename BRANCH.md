# feat(llm-mesh): account inventory V1 contract and pure classifier (h2a#1122 L1)

## Objective
- [x] Define the local account inventory contract and classify authenticated metadata for rhanka/h2a#1122.

## Scope / Guardrails
- [x] Use synthetic input in test-acct-inv-l1. No services, storage access, administrative lookup or release.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/llm-mesh/package.json`
  - `packages/llm-mesh/src/inventory.ts`
  - `packages/llm-mesh/src/inventory-metadata.ts`
  - `packages/llm-mesh/tests/inventory.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/llm-mesh/src/node/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [x] Defer version bump and release to L2 as requested. The package bump check may block L1.

## AI Flaky tests
- [x] No exceptions.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for L1.

## UAT Management
- [x] Verify generated rows using fixtures. No UI or CLI changes.

## Plan / Todo (lot-based)
- [x] Verify the branch and compare the stored record fields with the local writers.
- [x] Run the three failing cases in `packages/llm-mesh/tests/inventory.test.ts`.
- [x] Cover index damage, removal barriers, legacy ownership, unknown transports and invalid observations.
- [x] Export the V1 contract, isolate bad records and project visible rows.
- [x] Verify UTC milliseconds, exact row and origin keys, required dates and independent owner proof after review.
- [x] Check package and fixture types, build and verify the public ESM export. All 2,279 tests passed in 139 files with two workers.
