# Feature: /pages namespace contract and mesh composition (Pages PR 02)

## Objective
- [x] Declare `/pages` in the closed `@sentropic/contracts` namespace tuple and ship `createPagesNamespaceModule` behind `@sentropic/cluster-mesh/compose/pages`, with no Pages implementation imported by cluster-mesh.

## Scope / Guardrails
- [x] `@sentropic/contracts` 0.3.2 → 0.3.3: `/pages` appended after `/code-git`; the frozen 0.3.0 tuple and the `/code-git` R-C fixture digest stay byte-identical.
- [x] `@sentropic/cluster-mesh` 0.35.1 (main) → 0.41.0: `./compose/pages` export, `disabledNamespaceModule('/pages')`, contracts floor `^0.3.3`, comments catalog range `<0.42.0`.
- [x] Versions checked against the registry (curl, `Cache-Control: no-cache`) on 20/12: contracts latest 0.3.2, cluster-mesh latest 0.35.0; 0.41.0 is the next free above main (0.35.0) and the open PRs (#1292 0.35.1, #1298 0.36.0, #1300 0.37.0, #1293 0.39.0, #1304 0.40.0).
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
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/**`
  - `package-lock.json`
  - `api/package-lock.json` (via `BR02-EX1`)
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
  - [x] `BR02-EX1` (`api/package-lock.json`): rationale = the workspace link entry for `@sentropic/cluster-mesh` mirrors the package version (0.41.0) and its `@sentropic/contracts` floor (`^0.3.3`) after the origin/main merge; no `api/**` source file is touched. Impact = lockfile metadata only; API runtime and tests unchanged. Rollback = revert the lockfile hunk.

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
- [x] Lot 2b — Merge origin/main of 20/12 (#1222 Pages M1, #1282 cluster-mesh 0.35.0, #1301): conflicts resolved keeping both sides; cluster-mesh re-versioned to 0.41.0 (next free above main and the open PRs), comments catalog range moved to `<0.42.0` with its refusal test, `selected` fixture lock re-pinned on main's auth-hono 0.19.3 / llm-mesh 0.38.20 with the packed contracts 0.3.3 integrity kept.
- [x] Lot 2c — Re-merge origin/main after #1294 (remote workspace catalogue) landed mid-run: only BRANCH.md conflicted (kept ours); no overlap with `packages/cluster-mesh/**` or `packages/contracts/**`; main still at cluster-mesh 0.35.0 / contracts 0.3.2, so 0.41.0 stands.
- [x] Lot 2d — Re-merge origin/main after #1292 (return-flow grammar envelope, cluster-mesh 0.35.1) landed mid-run: conflicts resolved keeping both sides — main's comments 0.5.0 peer widening (`^0.3.0 || ^0.4.0 || ^0.5.0`) and fixture pin kept, our cluster-mesh 0.41.0 / contracts 0.3.3 line kept; 0.41.0 still the next free above main (0.35.1) and the open PRs (max 0.40.0).
- [ ] Lot 3 — PR CI green (validate-cluster-mesh lazy, ci-gate).
