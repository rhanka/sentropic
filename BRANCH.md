# Feature: Engram 0.28.0 Pin in Cluster Mesh (PIN-E0, engram plan/10 Row 18b)

## Objective
Move the `@sentropic/engram` pin and peer range in `@sentropic/cluster-mesh` and release qualification wiring to `0.28.0` (`>=0.28.0 <0.29.0`) in lockstep under scope exception `BR10-EX3` (engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Row 18b, `PIN-E0`, source `S6A:747`, `S1:1672-1676`).

## Scope / Guardrails
- Scope limited to the exact 12 Allowed paths of engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Row 18b (`PIN-E0`).
- Make-only workflow, no direct Docker/npm/Python commands.
- Branch development in isolated worktree `tmp/sj-row18b` on `feat/sj-row18b-engram-pin-028` (base `origin/main` `361f56f69b1eb7c5dd64d0bd841dfef8c126e7ab`, rebased 30/11 from `d6b9fb24d2`).
- Dedicated test environment `ENV=test-cluster-mesh` passed as last argument (never `ENV=dev`, never `ENV=test-mcp-platform`, never `make clean-all`).
- Atomic commits under 150 lines (except `package-lock.json`), selective `git add`, `make commit MSG="..."` single-line English, zero AI attribution trailers.
- Stop rule: if any suite requires a `cluster-mesh` source change beyond `ENGRAM_MEMORY_RANGE` to accept `0.28.0`, stop before committing the pin and report.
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
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile`
  - `.github/workflows/ci.yml`
  - `api/drizzle/*.sql`
- **Exception process**:
  - `BR10-EX3` (assigned by the sentropic conductor, 28/11; specification name `BRS1-EX1` at `S1:1672-1676`) declared in `## Feedback Loop` for `Makefile` (pin lines only: plan lines 1282/1318, now lines 1296/1332 on `origin/main`) and `.github/workflows/ci.yml` (pin lines 3603 and 3821 only).

## Feedback Loop
- `acknowledge`: `BR10-EX3` (assigned by the sentropic conductor, 28/11; specification name `BRS1-EX1`, `S1:1672-1676`) — scope exception for `Makefile` (pin lines only) and `.github/workflows/ci.yml` (pin lines only).
  - Rationale: Row 18b (`PIN-E0`, source `S6A:747`) tightens `ENGRAM_MEMORY_RANGE` and `peerDependencies["@sentropic/engram"]` from `>=0.22.0 <0.29.0` to `>=0.28.0 <0.29.0` so `6A-S1a` can rely on engram `0.28.0+`. The `qualify-published-install` `PEERS` tuples at `Makefile:1332` (plan `:1318`) and `.github/workflows/ci.yml:3603,3821` still pin `@sentropic/engram@0.22.0`, which fails peer-range validation once the floor moves to `>=0.28.0`.
  - Impact: Modifies only the `@sentropic/engram@0.22.0` -> `@sentropic/engram@0.28.0` version literal on `Makefile:1332` and `.github/workflows/ci.yml:3603,3821`; zero Make target, recipe, Dockerfile, or harness rule changes (`S1:1675`). (`Makefile:1296` `CLUSTER_MESH_PEER_TOOLS`, `package.json:39`, `packages/cluster-mesh/package.json:294`, `packages/cluster-mesh/tests/storage/cold-workspace.sh:132`, `scripts/ci/tool-locks.json`, and `packages/cluster-mesh/tests/engram-memory/intent-carriage.spec.ts:13` were already moved to `0.28.0` on `origin/main` by `c019d3f877` / `e9bc8505c8`.)
  - Rollback: Revert the lot commits together to restore `Makefile:1332`, `.github/workflows/ci.yml:3603,3821`, `packages/cluster-mesh/src/modules/catalog.ts:18`, `packages/cluster-mesh/package.json`, `package-lock.json`, `scripts/ci/publishable-ci-wiring.test.mjs:458`, and `packages/cluster-mesh/tests/mcp-memory.spec.ts` together, verified by the Row 18b gate.
- `acknowledge`: Conductor records (28/11, sentropic conductor):
  - Start condition satisfied: Row 14 merged (PR `#1087`, `d6b9fb24d2`).
  - Scope exception `BR10-EX3` assigned by the sentropic conductor for `Makefile` pin lines and `.github/workflows/ci.yml` pin lines only.
  - Disk free measured live at start: `54G` free on worktree, `${TMPDIR:-/tmp}`, and Docker data root (`/dev/mapper/ubuntu--vg-ubuntu--lv`, class C floor `20 GiB`).
  - Registry verification note: no Make target exists to run `npm view @sentropic/engram@0.28.0 version dist.integrity` inside the repo Node container; `@sentropic/engram@0.28.0` integrity (`sha512-GkRvw9Bbo02lxMUKlacRIwllbKlPl3Hva+hSYoezM6+Xc/D2cn6RjkIKJM7KilGqrt87okQ4Y3RKPWass8zsgA==`) is already locked in `package-lock.json:4352-4355` and `scripts/ci/tool-locks.json` and exercised by the cold-workspace and CI qualification lanes.
  - P1 (`MCP-L5`) note: no platform/broker source, export, API report, or P1 lock-closure input changes; verified locally via `make memory-l5-lint ENV=test-cluster-mesh` (`import-graph: ok (50 files, 103 edges)`) and `make memory-l5-verify ARTIFACT_MANIFEST=tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json ENV=test-cluster-mesh` (`import-graph packed: ok (30 files, 54 edges, manifest 5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a)`).
- `acknowledge`: Rebased 30/11 onto `origin/main` `361f56f69b1` (26 commits ahead of `d6b9fb24d2`); the Lot 2 pin diff re-applies cleanly (same 6 files, no upstream overlap except an appended test in `publishable-ci-wiring.test.mjs:895`). Disk `84G` free (class C floor `20 GiB`). The 28/11 stop is resolved by companion row 18b-2 (`PIN-E0-PKG`, amendment of 29/11, engram PR `#583`): it owns `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`, its `package-lock.json`, and `api/package-lock.json`, which fail deterministically in `tests/packaging/artifacts-tuple.spec.ts:74` and `tests/packaging/prepare-artifacts.spec.ts:82,108` after this pin. Row 18b commits with its 8 changed paths; the full gate runs on the stacked head.

## AI Flaky tests
- None (deterministic unit, packaging, CI wiring, lint, and no-Python suites only).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single isolated worktree `tmp/sj-row18b` for Row 18b)
- Rationale: Single bounded 12-file pin row in `@sentropic/cluster-mesh` and CI wiring.

## UAT Management (in orchestration context)
- Not applicable (dependency pin and CI wiring only; no UI/API runtime surface changes).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`, and engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Row 18b (`S6A:747`, `S1:1672-1676`).
  - [x] Create isolated worktree `tmp/sj-row18b` on `feat/sj-row18b-engram-pin-028` from `origin/main` (`d6b9fb24d2`).
  - [x] Verify branch (`harness check branch`: `PASS C1`) and live disk space (`54G` >= `20 GiB` class C floor).
  - [x] Re-confirm all plan line anchors on `origin/main` (`catalog.ts:18`, `Makefile:1296,1332`, `packages/cluster-mesh/package.json:3,269,294`, `package.json:39`, `ci.yml:3603,3821`, `cold-workspace.sh:132`, `publishable-ci-wiring.test.mjs:458`, `intent-carriage.spec.ts:13`, `mcp-memory.spec.ts:46-49,67,98-112`).
  - [x] Declare `BR10-EX3` (`BRS1-EX1`) in `BRANCH.md`.
- [x] **Lot 1 — RED / GUARD tests first**
  - [x] Update `packages/cluster-mesh/tests/mcp-memory.spec.ts` (partial-provider fixture `0.28.0`, incompatible fixtures `0.21.3`/`0.22.0`/`0.27.9`/`0.29.0`, range assertion `>=0.28.0 <0.29.0`).
  - [x] Update `scripts/ci/publishable-ci-wiring.test.mjs` (`CLUSTER_MESH_PEERS` `@sentropic/engram@0.28.0`).
  - [x] Confirm RED failures on `mcp-memory.spec.ts` and `publishable-ci-wiring.test.mjs`, and commit tests before pin changes.
- [x] **Lot 2 — Engram 0.28.0 pin and range (`PIN-E0`)**
  - [x] Update `packages/cluster-mesh/src/modules/catalog.ts:18` (`ENGRAM_MEMORY_RANGE = '>=0.28.0 <0.29.0'`).
  - [x] Update `packages/cluster-mesh/package.json` (`peerDependencies["@sentropic/engram"] = ">=0.28.0 <0.29.0"`, bump `"version"` from `0.27.1` to `0.27.2`).
  - [x] Sync root `package-lock.json` (`packages/cluster-mesh` stanza version `0.27.2` and peer range `>=0.28.0 <0.29.0`, zero unrelated lockfile churn).
  - [x] Update `Makefile:1332` and `.github/workflows/ci.yml:3603,3821` `PEERS` from `@sentropic/engram@0.22.0` to `@sentropic/engram@0.28.0` under `BR10-EX3`.
  - [x] Confirm `packages/cluster-mesh/tests/engram-memory/intent-carriage.spec.ts:13` executes and passes (`0.28.0`) with zero cluster-mesh source changes beyond `ENGRAM_MEMORY_RANGE`.
- [ ] **Lot 3 — Final validation & PR**
  - [ ] Measure live disk space >= `20 GiB` before running the Row 18b gate.
  - [ ] Run Row 18b gate: `make scope-check ENV=test-cluster-mesh && make test-cluster-mesh ENV=test-cluster-mesh && make typecheck-cluster-mesh ENV=test-cluster-mesh && make pack-cluster-mesh ENV=test-cluster-mesh && make -f packages/cluster-mesh/packaging.mk test-lazy-package ENV=test-cluster-mesh && make memory-l5-lint ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh`.
  - [ ] Run `make test-publishable-manifests SCOPE=scripts/ci/publishable-ci-wiring.test.mjs ENV=test-cluster-mesh` and diff-based scope check.
  - [ ] Push branch, open PR `chore(cluster-mesh): pin engram 0.28.0 (PIN-E0, engram plan/10 row 18b)`, and watch `gh pr checks` until green.
  - [ ] Commit deletion of `BRANCH.md` before merge (`rules/workflow.md:39-42`), push, watch CI green again, write report and `.done` marker (no merge, no publish).
