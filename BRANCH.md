# feat(llm-mesh): Linux account metadata reader (h2a#1122 L2)

## Objective
- [x] Read authenticated Linux enrollment metadata for rhanka/h2a#1122 on top of #1264.

## Scope / Guardrails
- [x] Use synthetic files in test-acct-inv-l2. No services, provider secrets, migrations or writes by the reader.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/llm-mesh/package.json`
  - `packages/llm-mesh/src/global.d.ts`
  - `packages/llm-mesh/src/node/index.ts`
  - `packages/llm-mesh/src/node/keyring/linux-inventory.ts`
  - `packages/llm-mesh/src/node/keyring/encrypted-file-keyring.ts`
  - `packages/llm-mesh/tests/inventory-linux.test.ts`
  - `packages/llm-mesh/tests/decision-public-surface.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [x] Keep source aggregation and CLI behavior in L3 and L4.
- [x] L2 review fix verified. Fail the store for unsafe or unreadable account leaves, isolate decode errors and reject malformed UTF-8 hints.
- [x] L2 retains the conservative short-read check. An incomplete read fails with `revision_changed`.

## AI Flaky tests
- [x] No exceptions.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for L2.

## UAT Management
- [x] Use isolated Linux fixtures and the package entry point. No UI or CLI changes.

## Plan / Todo (lot-based)
- [x] Verify the L1 base and run four failing cases in `packages/llm-mesh/tests/inventory-linux.test.ts`.
- [x] Pin directories and verify bounded reads for the fixed hints document and encrypted leaves.
- [x] Authenticate only the index, public record, ownership claim and removal marker. Reuse the L1 classifier.
- [x] Verify error isolation, key selection, file substitution and read-only behavior.
- [x] Verify that all ten encrypted fixtures return UTC milliseconds for enrollment, update and observation times.
- [x] Bump the patch version and matching test pin, typecheck, run the package tests and check packed exports. All 2,295 tests passed in 140 files.
