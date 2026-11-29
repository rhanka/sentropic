# SJ-7a — The binding in the v2 projection

## Objective

- [ ] Carry a closed, optional `SessionContextBindingV1` from the verified host binding into the v2 memory projection. Expose the binding type and both v2 profile identifiers through `@sentropic/mcp-platform/memory`.

## Scope / Guardrails

- [x] Build in `tmp/sj-row17` on `feat/sj-row17-session-binding`, stacked on rows 15, 15b and 16. The row 16 parent is `0454a648f59086518ab49e57b655c20f76df6f0b`.
- [x] Follow plan/10 row 17 and SJ §12 block C. Limit the component to the 12 allowed paths below and at most 150 lines of non-test code. Use verification sets `V-S` and `V-S-P1`.
- [ ] Confirm 10 expected changed paths against the parent after integration. They are the six source files, frozen inventory, memory API report, test and branch file listed below.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/mcp-platform/src/memory/contracts.ts`
  - [x] `packages/mcp-platform/src/memory/frozen-context.ts`
  - [x] `packages/mcp-platform/src/memory/context-projection.ts`
  - [x] `packages/mcp-platform/src/memory/context-validation.ts`
  - [x] `packages/mcp-platform/src/memory/invocation-context.ts`
  - [x] `packages/mcp-platform/src/memory/index.ts`
  - [x] `tools/memory-mcp-l5/exports-v1.json`
  - [x] `packages/mcp-platform/etc/mcp-platform-memory.api.md`
  - [x] `packages/mcp-platform/tests/memory-session-binding-v2.spec.ts`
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

- [x] Row 15 already bumped the platform from `0.4.2` to `0.4.3`. The CI job `enforce-package-bump` compares the PR head version with its merge base. This single unpublished stack meets the rule with the row 15 bump.
- [ ] If regeneration produces persistent root API report drift, split the report/export companion as required by plan/10 row 17 before acceptance.

## AI Flaky tests

- [x] Use the deterministic host fixture, linked in-memory SDK transports and local package manifests.

## Orchestration Mode (AI-selected)

- [x] One reviewed component in the P1 stack. The conductor executes RED on the row 16 parent before applying the replacement files, runs GREEN, and records the results and commits.

## UAT Management (in orchestration context)

- [ ] Refresh the cluster-mesh packaging fixture on the final platform bytes in row 17a.
- [ ] Under PD-26, row 17b integrates the component scopes, re-pins and qualifies both archives on the final stack head before the single P1 PR merges.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Define the receiving contract**
  - [x] Record the parent and scope. Write the five named cases from plan/10 row 17 in `packages/mcp-platform/tests/memory-session-binding-v2.spec.ts`.
- [ ] **Lot 1 — Verify RED and implement the contract**
  - [ ] Capture the parent result for all five cases. The new binding and v2 exports are the expected failures.
  - [ ] Integrate the v2-only session field, validate its closed shape, and qualify the named exports against the inventory and generated report.
- [ ] **Lot 2 — Run the row 17 gate**
  - [ ] `make scope-check ENV=test-mcp-platform`
  - [ ] `make api-extract-mcp-platform API_EXTRACT_LOCAL=1 ENV=test-mcp-platform`
  - [ ] `make test-mcp-platform SCOPE="tests/memory-session-binding-v2.spec.ts" ENV=test-mcp-platform`
  - [ ] `make typecheck ENV=test-typecheck`
  - [ ] `make api-extract-mcp-platform ENV=test-mcp-platform`
  - [ ] `make memory-l5-lint ENV=test-mcp-platform`
  - [ ] `make pack-mcp-platform ENV=test-mcp-platform`
  - [ ] `make check-no-python ENV=test-mcp-platform`
