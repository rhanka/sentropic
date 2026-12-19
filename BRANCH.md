# Feature: /pages namespace contract and mesh composition (Pages PR 02)

## Objective
- [x] Declare `/pages` in the closed `@sentropic/contracts` namespace tuple and ship `createPagesNamespaceModule` behind `@sentropic/cluster-mesh/compose/pages`, with no Pages implementation imported by cluster-mesh.

## Scope / Guardrails
- [x] `@sentropic/contracts` 0.3.2 → 0.3.3: `/pages` appended after `/code-git`; the frozen 0.3.0 tuple and the `/code-git` R-C fixture digest stay byte-identical.
- [x] `@sentropic/cluster-mesh` 0.31.5 → 0.31.6: `./compose/pages` export, `disabledNamespaceModule('/pages')`, contracts floor `^0.3.3`.
- [x] Versions checked against the registry (curl, `Cache-Control: no-cache`): contracts latest 0.3.2, cluster-mesh latest 0.31.5.
- [x] No API registry mount for `/pages` (deferred to a later Pages PR).
- [x] Make-only, ports 9631/5931/1631, `ENV=test-pages-pr02`, `DOCKER_CONTEXT=kiri`.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/contracts/package.json`
  - `packages/contracts/src/cluster-mesh-namespace.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/compose/pages.ts`
  - `packages/cluster-mesh/src/compose/disabled.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/**`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/**`
  - `ui/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `scripts/ci/**`
- **Exception process**:
  - [x] None declared.

## Feedback Loop
- [x] attention: target-design review `.tmp/rv/pages-cm-target/` is out of scope for this PR (owner order 19/12).
- [x] acknowledge: the `/code-git` N fixtures pin the 0.3.1 30-namespace set so the published R-C digest does not move.

## AI Flaky tests
- [x] None expected. No AI path is touched.

## Orchestration Mode (AI-selected)
- [x] Mono-branch. One builder, one test cycle.

## UAT Management (in orchestration context)
- [x] No UI change. No UAT.

## Plan / Todo (lot-based)
- [x] Lot 1 — `/pages` contract key and `compose/pages` module with unit and packed-consumer tests.
- [x] Lot 2 — Merge origin/main (cluster-mesh 0.31.5, contracts 0.3.2) and reallocate to contracts 0.3.3 and cluster-mesh 0.31.6.
- [x] Lot 2 gate — `make test-cluster-mesh SCOPE=tests/namespace-module-contract` 10/10, `SCOPE=tests/compose` 23/23, `make pack-contracts` pass.
- [ ] Lot 3 — PR CI green (validate-cluster-mesh lazy, ci-gate).
