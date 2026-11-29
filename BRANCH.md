# 6A-S0a-B — v2 projection through the broker

## Objective

- [ ] Verify that the provider receives the complete v2 memory projection and that the compiled memory tool requires exactly the `sub` and `tid` claims.

## Scope / Guardrails

- [x] Build row 16 in `tmp/sj-row16` on `feat/sj-row16-broker-v2`, stacked on row 15b at `d8c637f29b`.
- [x] Limit this component to six allowed paths and 150 lines of non-test code. Use the plan's `V-S` and `V-S-P1` verification sets.
- [ ] Confirm the four planned changes against the parent after integration of `BRANCH.md`, `packages/mcp-broker/tests/memory-v2-projection.spec.ts`, `packages/mcp-broker/package.json` and `package-lock.json`.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/mcp-broker/src/memory/compiled-dispatch.ts`
  - [x] `packages/mcp-broker/src/memory/context-projection.ts`
  - [x] `packages/mcp-broker/package.json`
  - [x] `packages/mcp-broker/tests/memory-v2-projection.spec.ts`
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

- [x] Apply the conductor's fallback for S6A:745 and retain `"private": true`. A changed public broker enters the blocking manifest check and lacks the required `pack-mcp-broker` target. [Pack inventory](scripts/ci/publishable-manifests.mjs#L37) · [Blocking check](scripts/ci/publishable-manifests.mjs#L812)
- [x] Conductor decision (29/11): no broker version bump. The broker stays private and the row changes no source file (GUARD row per plan/10 Row 16), so the bump rule does not apply; row 17b qualifies the broker archive (PD-26). The platform range `^0.4.2` admits `0.4.3` (SJ:668 t5).
- [x] No scope exception requested.

## AI Flaky tests

- [x] Use the deterministic host fixture, compiled dispatch and an in-process provider spy.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for row 16. The conductor runs the gates, commits the tests first and integrates the separately reviewed component in the single P1 stack PR under PD-26.

## UAT Management (in orchestration context)

- [ ] Qualify both archives on the row 17b head with the final platform dependency and committed lock in the P1 gate.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Confirm the receiving base**
  - [x] Trace the row 15b host profile through the platform projector, broker selection and provider invocation against S6A:745 and SJ:668 t5.
- [ ] **Lot 1 — Guard the broker and prepare its manifest**
  - [x] Write the named GUARD and its mandate-dropping dispatch mutation in `packages/mcp-broker/tests/memory-v2-projection.spec.ts`.
  - [x] Parent result at d8c637f29b: GUARD 2/2 passed (make test-mcp-broker SCOPE=tests/memory-v2-projection.spec.ts ENV=test-mcp-broker). Mutation (claims check disabled in compiled-dispatch.ts:192): GUARD failed, 1 failed / 1 passed, exit 2; file restored.
  - [x] No package or lockfile change (GUARD row).
- [ ] **Lot 2 — Run the row 16 gate**
  - [ ] `make scope-check ENV=test-mcp-broker`
  - [ ] `make test-mcp-broker SCOPE="tests/memory-v2-projection.spec.ts" ENV=test-mcp-broker`
  - [ ] `make typecheck-mcp-broker ENV=test-mcp-broker`
  - [ ] `make memory-l5-lint ENV=test-mcp-broker`
  - [ ] `make check-no-python ENV=test-mcp-broker`
