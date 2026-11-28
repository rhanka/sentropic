# 6A-S0a-P2 — The v2 projection of the memory contract

## Objective

- [ ] Carry the host's verified claims and optional h2a mandate through the v2 memory projection.

## Scope / Guardrails

- [x] Limit this branch to the ten allowed paths for row 15b of engram plan/10 and 150 added nonblank, non-comment lines of non-test code.
- [x] Work in `tmp/sj-row15` on `feat/sj-row15b-v2-projection`, stacked on row 15 at `3037215076`.
- [x] Preserve the v1 projection and the six tool descriptors. Keep new types inside the package until row 17.
- [x] Keep the platform at `0.4.3`. Row 17b owns the release tuple under PD-26.
- [x] Use `ENV=test-mcp-platform` for package gates and `ENV=test-typecheck` for typechecking, with `ENV` last.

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

## AI Flaky tests

- [x] Use the deterministic host fixture and literal v1 expectations for the projection tests.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for row 15b. The conductor owns verification, commits and integration into the P1 stack.

## UAT Management (in orchestration context)

- [ ] Qualify the public memory projector and the row 15 transport case in the package test environment.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read S6A:745, SJ:576 and SJ:582, the row 15 transport and the platform's projection and validation code.
- [ ] **Lot 1 — Verified claims and mandate**
  - [x] Add the row 15b RED and GUARD to `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`.
  - [ ] Record the missing v2 claims and the passing GUARD on the row 15 sources. Commit the tests first.
  - [ ] Integrate the v2 projector and the claim/mandate consistency checks after the RED commit.
- [ ] **Lot 2 — Final validation**
  - [ ] Run `make scope-check ENV=test-mcp-platform`.
  - [ ] Run `make api-extract-mcp-platform API_EXTRACT_LOCAL=1 ENV=test-mcp-platform` and review both reports.
  - [ ] Run `make test-mcp-platform SCOPE="tests/memory-call-context-and-v2-claims.spec.ts" ENV=test-mcp-platform`.
  - [ ] Run `make typecheck ENV=test-typecheck` and `make api-extract-mcp-platform ENV=test-mcp-platform`.
  - [ ] Run `make memory-l5-lint ENV=test-mcp-platform`, `make pack-mcp-platform ENV=test-mcp-platform` and `make check-no-python ENV=test-mcp-platform`.
