# Feature: Engram 0.28.0 pin in Cluster Mesh (PIN-E0 + PIN-E0-PKG, engram plan/10 Rows 18b and 18b-2, stacked)

## Objective
Move the `@sentropic/engram` pin and peer range in `@sentropic/cluster-mesh` and release qualification wiring to `0.28.0` (`>=0.28.0 <0.29.0`) in lockstep under scope exception `BR10-EX3` (Row 18b `PIN-E0`, source `S6A:747`, `S1:1672-1676`), and follow the `0.27.2` candidate tuple and the `0.28.0` peer range into the selected packaging fixture and the API lock (Row 18b-2 `PIN-E0-PKG`, engram PR `#583`); no other change.

## Scope / Guardrails
- Scope limited to the union of the exact Allowed paths of engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Row 18b (`PIN-E0`, 12 paths) and Row 18b-2 (`PIN-E0-PKG`, 4 paths): 15 distinct paths listed under `## Branch Scope Boundaries`.
- Stack record: parent Row 18b branch `feat/sj-row18b-engram-pin-028` at `b21ea2e415` (8 changed files); this Row 18b-2 branch `feat/sj-row18b2-engram-pin-pkg` from `b21ea2e415` (base `origin/main` `361f56f69b1eb7c5dd64d0bd841dfef8c126e7ab`, 4 changed files); union aggregate `origin/main..HEAD` is 11 distinct files (`BRANCH.md` shared; `package.json`, `cold-workspace.sh`, `tool-locks.json`, `intent-carriage.spec.ts` already at `0.28.0` on `origin/main`, zero edits).
- Rollback: revert the stacked lots together (Row 18b pin plus Row 18b-2 refresh).
- Make-only workflow, no direct Docker/npm/Python commands.
- Branch development in isolated worktree `tmp/sj-row18b` on `feat/sj-row18b2-engram-pin-pkg`.
- Dedicated test environment `ENV=test-cluster-mesh` passed as last argument (never `ENV=dev`, never `make clean-all`).
- Atomic commits under 150 lines, selective `git add`, `make commit MSG="..."` single-line English, zero AI attribution trailers.
- Stop rule: no `cluster-mesh` source change beyond `ENGRAM_MEMORY_RANGE` at `packages/cluster-mesh/src/modules/catalog.ts:18`.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `package.json`
  - `package-lock.json`
  - `packages/cluster-mesh/tests/storage/cold-workspace.sh`
  - `scripts/ci/tool-locks.json`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `packages/cluster-mesh/tests/engram-memory/intent-carriage.spec.ts`
  - `packages/cluster-mesh/tests/mcp-memory.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `api/package-lock.json`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `packages/cluster-mesh/src/**`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile`
  - `.github/workflows/ci.yml`
  - `api/drizzle/*.sql`
- **Exception process**:
  - `BR10-EX3` (assigned by the sentropic conductor, 28/11; specification name `BRS1-EX1` at `S1:1672-1676`) declared in `## Feedback Loop` for `Makefile` (pin line only: `Makefile:1332`) and `.github/workflows/ci.yml` (pin lines only: `:3603,:3821`).

## Feedback Loop
- `acknowledge`: `BR10-EX3` (assigned by the sentropic conductor, 28/11; specification name `BRS1-EX1`, `S1:1672-1676`) — scope exception for `Makefile` (pin lines only) and `.github/workflows/ci.yml` (pin lines only).
  - Rationale: Row 18b (`PIN-E0`, source `S6A:747`) tightens `ENGRAM_MEMORY_RANGE` and `peerDependencies["@sentropic/engram"]` from `>=0.22.0 <0.29.0` to `>=0.28.0 <0.29.0` so `6A-S1a` can rely on engram `0.28.0+`. The `qualify-published-install` `PEERS` tuples at `Makefile:1332` and `.github/workflows/ci.yml:3603,3821` still pin `@sentropic/engram@0.22.0`, which fails peer-range validation once the floor moves to `>=0.28.0`.
  - Impact: Modifies only the `@sentropic/engram@0.22.0` -> `@sentropic/engram@0.28.0` version literal on `Makefile:1332` and `.github/workflows/ci.yml:3603,3821`; zero Make target, recipe, Dockerfile, or harness rule changes (`S1:1675`). (`Makefile:1296` `CLUSTER_MESH_PEER_TOOLS`, `package.json:39`, `packages/cluster-mesh/package.json:294`, `packages/cluster-mesh/tests/storage/cold-workspace.sh:132`, `scripts/ci/tool-locks.json`, and `packages/cluster-mesh/tests/engram-memory/intent-carriage.spec.ts:13` were already moved to `0.28.0` on `origin/main` by `c019d3f877` / `e9bc8505c8`.)
  - Rollback: Revert the stacked lots together to restore `Makefile:1332`, `.github/workflows/ci.yml:3603,3821`, `packages/cluster-mesh/src/modules/catalog.ts:18`, `packages/cluster-mesh/package.json`, `package-lock.json`, `scripts/ci/publishable-ci-wiring.test.mjs:458`, `packages/cluster-mesh/tests/mcp-memory.spec.ts`, the selected fixture tuple and lock, and `api/package-lock.json` together, verified by the stacked gate.
- `acknowledge`: Row 18b-2 source (amendment of 29/11, engram PR `#583`) — moving engram to `0.28.0` fails the cluster-mesh packaging guards deterministically (`prepare-artifacts.spec.ts:51` peer range equality, `:108` frozen-pin path, selected-fixture alignment) and the CI lock check on `api/package-lock.json`.
  - Rationale: follow the `0.27.1` -> `0.27.2` candidate tuple and the `>=0.28.0 <0.29.0` peer range into the selected fixture and the API lock so the packaging specs and the CI lock check pass on the stacked head.
  - Impact: fixture `package.json` and lock tuple `0.27.1` -> `0.27.2`, fixture lock peer range `>=0.22.0 <0.29.0` -> `>=0.28.0 <0.29.0` (mirrors precedent `c019d3f877`; the `refresh-lazy-package-lock` run also rewrote the `mcp-platform` sibling to a stale local-pack `file:` entry, which was reverted to the registry URL + integrity contract that `check-lock-integrity.mjs` asserts), plus the `make lock-api` receiving-head sync (`cluster-mesh` `0.27.1` -> `0.27.2` with the `0.28.0` peer range, `auth-hono` `0.18.1` -> `0.18.2`, `mcp-platform` `0.4.2` -> `0.4.3`, matching the workspace manifests at `origin/main`).
  - Rollback: revert this lot together with Row 18b.
- `acknowledge`: Conductor records (28/11, sentropic conductor): start condition satisfied (Row 14 merged, PR `#1089`, `d6b9fb24d2`); scope exception `BR10-EX3` assigned for `Makefile` pin lines and `.github/workflows/ci.yml` pin lines only; disk free measured live at start (`54G` on worktree, class C floor `20 GiB`).
- `acknowledge`: Rebased 30/11 onto `origin/main` `361f56f69b1` (26 commits ahead of `d6b9fb24d2`); the 28/11 stop is resolved by companion Row 18b-2 (`PIN-E0-PKG`, amendment of 29/11, engram PR `#583`).
- `acknowledge`: Carbon review on PR `#1093` (30/11, REQUEST CHANGES): stack-head `BRANCH.md` declared only Row 18b-2 paths and dropped the `BR10-EX3` rationale block. Fixed in Lot 3 by declaring the 15-path union and restoring the `BR10-EX3` rationale, impact, and rollback on the stacked head.
- `acknowledge`: Disk `84G` free on worktree, `${TMPDIR:-/tmp}`, and Docker data root (class C floor `20 GiB`).

## AI Flaky tests
- None (deterministic unit, packaging, CI wiring, lint, and no-Python suites only).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single isolated worktree `tmp/sj-row18b` for Rows 18b + 18b-2)
- Rationale: Bounded 15-path pin stack: 12-file pin row plus 4-file pin companion (`BRANCH.md` shared).

## UAT Management (in orchestration context)
- Not applicable (dependency pin, fixture/lock sync, and CI wiring only; no UI/API runtime surface changes).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `plan/BRANCH_TEMPLATE.md`, and engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Rows 18b (`S6A:747`, `S1:1672-1676`) and 18b-2 (engram PR `#583`).
  - [x] Create isolated worktree `tmp/sj-row18b` and verify branch (`harness check branch`: `PASS C1`) and live disk space (`84G` >= `20 GiB` class C floor).
  - [x] Declare `BR10-EX3` (`BRS1-EX1`) in `BRANCH.md`.
- [x] **Lot 1 — Row 18b pin (`PIN-E0`, parent `b21ea2e415`)**
  - [x] Update `packages/cluster-mesh/src/modules/catalog.ts:18` (`ENGRAM_MEMORY_RANGE = '>=0.28.0 <0.29.0'`).
  - [x] Update `packages/cluster-mesh/package.json` (peer range `>=0.28.0 <0.29.0`, version `0.27.1` -> `0.27.2`).
  - [x] Sync root `package-lock.json` (zero unrelated lockfile churn).
  - [x] Update `Makefile:1332` and `.github/workflows/ci.yml:3603,3821` `PEERS` to `@sentropic/engram@0.28.0` under `BR10-EX3`.
  - [x] GUARD tightening: `packages/cluster-mesh/tests/mcp-memory.spec.ts`, `scripts/ci/publishable-ci-wiring.test.mjs`.
- [x] **Lot 2 — Row 18b-2 fixture and API lock refresh (`PIN-E0-PKG`)**
  - [x] Run `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-cluster-mesh`.
  - [x] Bump selected fixture tuple `0.27.1` -> `0.27.2` and peer range to `>=0.28.0 <0.29.0` (mirrors `c019d3f877`).
  - [x] Sync `api/package-lock.json` via `make lock-api ENV=test-cluster-mesh`.
  - [x] Record union of 18b and 18b-2 with parents and file counts in `BRANCH.md`.
- [ ] **Lot 3 — Carbon review fix, PR sync, merge-prep**
  - [x] Rewrite stack-head `BRANCH.md` as the 15-path union of Rows 18b and 18b-2 (each lot's parent and file count in `## Scope / Guardrails`).
  - [x] Restore the `BR10-EX3` (`BRS1-EX1`) rationale, impact, and rollback in `## Feedback Loop`.
  - [x] Aggregate `make scope-check SCOPE_BASE=origin/main ENV=test-cluster-mesh` returns `PASS C2` (plus direct `harness check scope` over the 11 aggregate files: `PASS C2`) and Row 18b-2 gate: `test-lazy-package` (17 files / 149 tests pass), `test-ci-lockfile-installs` 10/11 (sole failure is the pre-existing `BRLOCK-EX1` review expiry, byte-identical on `origin/main`, fixed by open PR `#1094`).
  - [x] Push (`1e3a86fc61`), sync PR `#1093` body from `BRANCH.md` (exact text via REST; `gh pr edit` hard-fails on the Projects-classic sunset warning), keep `BRANCH.md` until CI is green (known block: `BRLOCK-EX1` expiry, fixed by open PR `#1094` — rebase once merged, do not fix here).
  - [ ] Once PR `#1094` merges and the rebased CI run is fully green: commit deletion of `BRANCH.md`, push, no merge.
