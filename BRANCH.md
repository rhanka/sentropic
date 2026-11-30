# Feature: Engram 0.28.0 pin follow-up (PIN-E0-PKG, engram plan/10 Row 18b-2, stacked on 18b)

## Objective
Refresh the cluster-mesh selected packaging fixture and its lock plus the API lock on the engram `0.28.0` pin of Row 18b (`PIN-E0`, source amendment of 29/11, engram PR `#583`); no other change. Stacked on Row 18b; every row depending on 18b also requires 18b-2.

## Stack record (union of 18b and 18b-2)
- Parent Row 18b (`PIN-E0`): branch `feat/sj-row18b-engram-pin-028` at `b21ea2e415` (3 commits: `bc10d40608` BRANCH.md, `6eed0887b8` GUARD tightening, `b21ea2e415` pin). Changed 8 files: `BRANCH.md`, `packages/cluster-mesh/tests/mcp-memory.spec.ts`, `scripts/ci/publishable-ci-wiring.test.mjs`, `packages/cluster-mesh/src/modules/catalog.ts`, `packages/cluster-mesh/package.json`, `package-lock.json`, `Makefile` (`:1332` PEERS only, `BR10-EX3`), `.github/workflows/ci.yml` (`:3603,:3821` PEERS only, `BR10-EX3`).
- This Row 18b-2 (`PIN-E0-PKG`): branch `feat/sj-row18b2-engram-pin-pkg` from `b21ea2e415` (base `origin/main` `361f56f69b1eb7c5dd64d0bd841dfef8c126e7ab`). Changes exactly 4 files: `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`, its `package-lock.json`, `api/package-lock.json`, `BRANCH.md`.
- Union file count: 11 distinct files (8 + 4, `BRANCH.md` shared). Rollback: revert this lot together with Row 18b.

## Scope / Guardrails
- Scope limited to the exact 4 Allowed paths of engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Row 18b-2 (`PIN-E0-PKG`).
- Make-only workflow, no direct Docker/npm/Python commands.
- Branch development in isolated worktree `tmp/sj-row18b` on `feat/sj-row18b2-engram-pin-pkg` (base `origin/main` `361f56f69b1eb7c5dd64d0bd841dfef8c126e7ab`, parent `b21ea2e415`).
- Dedicated test environment `ENV=test-cluster-mesh` passed as last argument (never `ENV=dev`, never `make clean-all`).
- Atomic commits under 150 lines, selective `git add`, `make commit MSG="..."` single-line English, zero AI attribution trailers.
- Stop rule: fixture/lock refresh only; no `cluster-mesh` source change of any kind in this lot.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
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
  - No conditional path is touched in this lot, so no new exception is needed; `BR10-EX3` (`BRS1-EX1`) is inherited from the parent Row 18b for its `Makefile:1332` and `.github/workflows/ci.yml:3603,3821` pin lines.

## Feedback Loop
- `acknowledge`: Row 18b-2 source (amendment of 29/11, engram PR `#583`) — moving engram to `0.28.0` fails the cluster-mesh packaging guards deterministically (`prepare-artifacts.spec.ts:51` peer range equality, `:108` frozen-pin path, selected-fixture alignment) and the CI lock check on `api/package-lock.json:152,:173`. Row 18b already lists 12 files, so these three cannot join it.
  - Rationale: follow the `0.27.1` -> `0.27.2` candidate tuple and the `>=0.28.0 <0.29.0` peer range into the selected fixture and the API lock so the packaging specs and the CI lock check pass on the stacked head.
  - Impact: fixture `package.json` and lock tuple `0.27.1` -> `0.27.2`, fixture lock peer range `>=0.22.0 <0.29.0` -> `>=0.28.0 <0.29.0` (mirrors precedent `c019d3f877`; the `refresh-lazy-package-lock` run also rewrote the `mcp-platform` sibling to a stale local-pack `file:` entry, which was reverted to the registry URL + integrity contract that `check-lock-integrity.mjs` asserts), plus the `make lock-api` receiving-head sync (`cluster-mesh` `0.27.1` -> `0.27.2` with the `0.28.0` peer range, `auth-hono` `0.18.1` -> `0.18.2`, `mcp-platform` `0.4.2` -> `0.4.3`, matching the workspace manifests at `origin/main`).
  - Rollback: revert this lot together with Row 18b.
- `acknowledge`: Fixture refresh ran via the plan's refresh path `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-cluster-mesh`; the candidate tuple bump mirrors precedent `c019d3f877` (PR `#1077`). API lock synced via `make lock-api ENV=test-cluster-mesh` (no ERESOLVE; `up to date`).
- `acknowledge`: Disk `84G` free on worktree, `${TMPDIR:-/tmp}`, and Docker data root (class C floor `20 GiB`).

## AI Flaky tests
- None (deterministic packaging specs and lock checks only).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single isolated worktree `tmp/sj-row18b` for Rows 18b + 18b-2)
- Rationale: Bounded 4-file pin companion stacked on the 8-file pin row.

## UAT Management (in orchestration context)
- Not applicable (fixture and lock sync only; no UI/API runtime surface changes).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md` and engram `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md` Row 18b-2 (engram PR `#583`).
  - [x] Create branch `feat/sj-row18b2-engram-pin-pkg` from Row 18b head `b21ea2e415`.
  - [x] Verify branch and live disk space (`84G` >= `20 GiB` class C floor).
- [x] **Lot 1 — Fixture and API lock refresh (`PIN-E0-PKG`)**
  - [x] Run `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-cluster-mesh`.
  - [x] Bump selected fixture tuple `0.27.1` -> `0.27.2` and peer range `>=0.22.0 <0.29.0` -> `>=0.28.0 <0.29.0` (mirrors `c019d3f877`).
  - [x] Sync `api/package-lock.json` via `make lock-api ENV=test-cluster-mesh`.
  - [x] Record union of 18b and 18b-2 with parents and file counts in `BRANCH.md`.
- [x] **Lot 2 — Final validation & PR**
  - [x] Row 18b-2 gate on stacked head `42d92d40c7`: `make scope-check` (`PASS C2`), `make -f packages/cluster-mesh/packaging.mk test-lazy-package` (17 files / 149 tests pass, incl. `prepare-artifacts.spec.ts:51,:108` and `artifacts-tuple.spec.ts:74`), `make test-ci-lockfile-installs` (10/11; the single failure is the pre-existing `BRLOCK-EX1` review expiry `2026-11-30T00:00:00Z`, byte-identical on `origin/main`, outside both rows' scopes).
  - [x] Row 18b full gate on the stacked head (ports `API_PORT=9741 UI_PORT=5941 MAILDEV_UI_PORT=1841`): `test-cluster-mesh` (2088 passed, 0 failed), `typecheck-cluster-mesh`, `pack-cluster-mesh` (`PASS @sentropic/cluster-mesh@0.27.2`), `memory-l5-lint` (`import-graph: ok`), `check-no-python` (`ZERO PYTHON OK`), `test-publishable-manifests` (43/43). Disk `80G` free.
  - [ ] Push both branches, open one PR `chore(cluster-mesh): pin engram 0.28.0 (rows 18b, 18b-2)` (no merge).
  - [ ] Write report to `.tmp/rv/sj-row18b.md` and `.tmp/rv/sj-row18b.done` marker.
