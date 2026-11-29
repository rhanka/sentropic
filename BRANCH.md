# 6A-S0a-P2 — The v2 projection of the memory contract

## Objective

- [x] Carry the host's verified claims through the v2 memory projection and include the bound h2a mandate only for a verified context-assembly claim.

## Scope / Guardrails

- [x] Work in `tmp/sj-row15` on `feat/sj-row15b-v2-projection`. The row 15 parent is `8e19c09f1a829e3cd789b0ef0ab8083517f080ee`.
- [x] Row 15b adds 100 of 150 permitted nonblank, non-comment lines of non-test code.
- [x] **Changed paths since the row 15 parent (6 of 12 at builder handoff)**
  - [x] `BRANCH.md`
  - [x] `packages/mcp-platform/src/memory/context-projection.ts`
  - [x] `packages/mcp-platform/src/memory/context-validation.ts`
  - [x] `packages/mcp-platform/src/memory/contracts.ts`
  - [x] `packages/mcp-platform/src/memory/frozen-context.ts`
  - [x] `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`
- [x] Preserve the v1 projection and the six tool descriptors. Keep new types inside the package until row 17.
- [x] Row 15 set `@sentropic/mcp-platform` to `0.4.3`.
- [x] Use verification sets `V-S` and `V-S-P1`, with `ENV=test-mcp-platform` for package gates and `ENV=test-typecheck` for typechecking.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/mcp-platform/src/memory/contracts.ts`
  - [x] `packages/mcp-platform/src/memory/frozen-context.ts`
  - [x] `packages/mcp-platform/src/memory/context-projection.ts`
  - [x] `packages/mcp-platform/src/memory/context-validation.ts`
  - [x] `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`
  - [x] `packages/mcp-platform/etc/mcp-platform.api.md`
  - [x] `packages/mcp-platform/etc/mcp-platform-memory.api.md`
  - [x] `packages/mcp-platform/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [ ] Record any scope exception with its reason, impact and rollback before changing a conditional or forbidden path.
- [x] Expect `validate-cluster-mesh (source)` and `validate-cluster-mesh (lazy)` to fail on component heads while the selected fixture pins platform `0.4.2`. Row 17a refreshes the fixture manifest and lockfile against the final platform bytes.
- [x] Expect `memory-l5-qualification` to fail on component heads while the P1 manifest pins the previous inputs. Under PD-26, row 17b sets the broker's platform dependency to `^0.4.3`, updates the root lockfile and rotates the P1 manifest and archives. `ci-gate` reflects these component-head failures.

## AI Flaky tests

- [x] Use the deterministic host fixture and literal v1 expectations for the projection tests.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for row 15b. The conductor owns verification, commits and integration into the P1 stack.

## UAT Management (in orchestration context)

- [x] On `d8c637f29b` the scoped transport, projector and GUARD tests passed 3/3 (exit 0). The full platform suite passed 366/366 across 40 files (exit 0). See `.tmp/rv/sj-row15b-green.log` and `.tmp/rv/sj-row15b-full.log`.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read S6A:745, SJ:576 and SJ:582, the row 15 transport and the platform's projection and validation code.
- [x] **Lot 1 — Verified claims and mandate**
  - [x] Add the row 15b RED and GUARD to `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`.
  - [x] Test commit `6bf033d8b4` recorded the RED. The scoped run exited 2 on the missing `verified_claims.claims` field. The transport case and GUARD passed. See `.tmp/rv/sj-row15b-red-evidence.log`.
  - [x] Implement the v2 projector and claim/mandate consistency checks in `d8c637f29b`.
  - [x] B1 accepts a valid host-only capture mandate with ordinary claims and rejects a context-assembly mandate without its claim. The projection test covers both cases.
  - [x] B4 adds rejection cases for an unknown wire profile, expiry at the host clock, empty signatures and an unsupported signature algorithm.
- [ ] **Lot 2 — Final validation of the review fixes (conductor records each exit status)**
  - [ ] Run `make scope-check ENV=test-mcp-platform`.
  - [ ] Run `make api-extract-mcp-platform API_EXTRACT_LOCAL=1 ENV=test-mcp-platform`, review both reports and add each changed report to the ledger and count.
  - [ ] Run `make test-mcp-platform SCOPE="tests/memory-call-context-and-v2-claims.spec.ts" ENV=test-mcp-platform`.
  - [ ] Run `make typecheck ENV=test-typecheck`.
  - [ ] Run `make api-extract-mcp-platform ENV=test-mcp-platform`.
  - [ ] Run `make memory-l5-lint ENV=test-mcp-platform`.
  - [ ] Run `make pack-mcp-platform ENV=test-mcp-platform`.
  - [ ] Run `make check-no-python ENV=test-mcp-platform`.
