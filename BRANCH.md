# SJ Row 18 — 6A-S0b SQLite kernel pre-lot

## Objective

- [ ] Provide `fenced-writers-v1`, `immutable-boundaries-v1` and `scope-outbox-v1` on the SQLite kernel for `session-db` and `engram-memory`, under process isolation and exclusive locking, with no sidecar table.

## Scope / Guardrails

- [x] Build in `tmp/sj-row18` on `feat/sj-row18-sqlite-kernel`, from `origin/main` `f3becf100d`.
- [x] Follow plan/10 row 18 (6A-S0b). Limit the change to the 8 allowed paths below (6 row files + 2 packaging guards). Verification sets `V-S`, `V-S-CM`.
- [x] Owner decision of 30/11: the R2/R7a/R3 writer belongs to sentropic in `cluster-mesh`; the handoff is internal, not an external prerequisite.
- [x] At the parent, `session-db` appears in no file under `packages/cluster-mesh/src/storage/`.
- [x] Shared-file order: plan/09 rows 15 (S1b), 16 (S2g), 17 (S3) and 24 (L3b-S gate) all list `src/storage/sqlite/index.ts`. At the parent none is merged (no `journal.ts`, `fences.ts`, `generations.ts`, `pins.ts`, `scheduler.ts`, `barriers.ts`, `purge.ts`, `migrations.ts` under `src/storage/sqlite/`; no `sqlite-journal/fences/generations/lifecycle/crashes` specs). This row builds first on `index.ts`; those rows rebase on it if built later.
- [x] `comments` keeps the lot-1 durable subset: `tests/storage/sqlite-lanes.spec.ts` withholds the trio for `comments` and is outside the allowed set.
- [x] No new tables: the store keeps exactly `cm_meta`, `cm_ownership`, `cm_scopes`.
- [x] Non-test code stays under 150 lines per commit. No Python, no secret, no legacy fallback.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/cluster-mesh/src/storage/sqlite/index.ts`
  - [x] `packages/cluster-mesh/src/storage/contracts.ts`
  - [x] `packages/cluster-mesh/tests/storage/sqlite-fenced-outbox-profiles.spec.ts`
  - [x] `packages/cluster-mesh/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [x] `session-db` joins `STORAGE_MODULE_IDS` in `contracts.ts`; grants for it were refused as unknown before.
- [x] `session-db` and `engram-memory` run the root-staged composition (mirrored from `staged-factory.ts`, whose `comments`-only guard is not editable here); `staged-units-v1` stays unadvertised for them.
- [x] Guard extension (8 files total, within the 12-file cap): the 0.27.3 bump trips `prepare-artifacts.spec.ts` (`isPackOnlyDevBump` false for a release patch), so the selected fixture tuple must track the candidate per the commissioning-rules guard provision; precedent row 17a (`f63544c54d`). No implementation file outside the row-18 list is needed; the RED spec itself needs nothing beyond Allowed.

## AI Flaky tests

- [x] Real temp-file databases under the OS temp dir; no Postgres, no network.
- [x] Cross-process refusal uses a real child `node` process with `busy_timeout = 0`; refusal is immediate, child timeout 15s.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [x] Rationale: single-package pre-lot, one test file, serial order already recorded above.

## UAT Management (in orchestration context)

- [x] No UI surface; no UAT.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Branch and receiving contract**
  - [x] Worktree `tmp/sj-row18` from `origin/main`, branch `feat/sj-row18-sqlite-kernel` verified.
  - [x] Record parent, plan/09 shared-file order and the `session-db` receiving state above.
- [x] **Lot 1 — RED spec**
  - [x] Write `tests/storage/sqlite-fenced-outbox-profiles.spec.ts` with the exact row-18 case.
  - [x] Run the scoped suite and record the RED failure (`session-db is a known storage module`, then green after Lot 2).
- [x] **Lot 2 — Kernel implementation**
  - [x] Admit `session-db` in `contracts.ts`; extend the durable profile set and the staged composition in `sqlite/index.ts`.
  - [ ] Bump `packages/cluster-mesh` patch version with the lock in sync.
  - [x] Scoped suite green.
- [x] **Lot 3 — Gate and PR**
  - [x] Run the exact row-18 gate: `scope-check` PASS; scoped `test-cluster-mesh` PASS (1/1, no type errors); `pack-cluster-mesh` PASS (`0.27.3`); `check-no-python` ZERO PYTHON OK. `make typecheck` stops in `prepare-node-workspace` (api image `audit-gate`: live `ws` HIGH `GHSA-37g9-w4hg-h9qr`); the root lock is byte-identical to `origin/main` except the 0.27.3 line, so main rebuilds fail the same way — environmental, needs a `.security` allowlist update outside this row.
  - [x] `typecheck-cluster-mesh` green; `prepare-artifacts.spec.ts` 20/20 with the refreshed fixture.
- [x] Post-`main` refresh (one-line `mcp-platform` integrity pin): full gate green — `scope-check`, scoped suite 1/1, `test-lazy-package`, `typecheck`, `pack-cluster-mesh` (`0.27.3`), `check-no-python`.
  - [ ] Open the PR, reach fully green CI, remove `BRANCH.md` in the final merge-prep commit, do not merge.
