# Row 17a — Refresh of the cluster-mesh packaging fixture

## Objective

- [x] Refresh `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` and `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` on the final `@sentropic/mcp-platform` `0.4.3` stack bytes from rows 15–17.

## Scope / Guardrails

- [x] Build in `tmp/sj-row17a` on `feat/sj-row17a-pkg-refresh`, stacked on row 17 head `a24f0b1a17` (rows 15, 15b, 16, 17 below: `@sentropic/mcp-platform` at `0.4.3`, `@sentropic/mcp-broker` private at `0.1.0`).
- [x] Follow `plan/10` Row 17a (`PKG-R`) with verification sets `V-S` and `V-S-CM`. Restrict changes to the 3 allowed paths below.
- [x] Keep `BRANCH.md` for the stack; do not delete it and do not open a separate PR (stacked PR opens at row 17b).

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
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

- [x] `@sentropic/mcp-platform@0.4.3` is unpublished on the registry on this stack; packed same-PR sibling receipts from the stack bytes (`make ci-package-candidate` + `make pack-candidate-siblings`, `sha256=56d95363ac90a295b56cc55077de8e063742ee8a6b43283bb6607ce5e625854c`) and refreshed the selected lockfile with `SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json` (`integrity=sha512-0ZNXR/A2iObChKTBCR7WVmdhQPzsUH/lI5+IxAFuYWFgI6v46FbauqQqz42tTnePZ+jnj/bP8/5dxfKC6zV+Lw==`, registry `resolved` URL retained for `check-lock-integrity.mjs`).
- [x] No scope exception requested.

## AI Flaky tests

- [x] Deterministic packaging fixtures and local Docker qualification (`ENV=test-cluster-mesh`).

## Orchestration Mode (AI-selected)

- [x] Stacked BUILD row (`feat/sj-row17a-pkg-refresh` on `a24f0b1a17`); single refresh commit before row 17b (`P1-RP`).

## UAT Management (in orchestration context)

- [x] Row 17a gate verified; row 17b (`P1-RP`) integrates and qualifies the final stack head before the single P1 PR merges.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Verify branch and fixture baseline**
  - [x] Confirm `feat/sj-row17a-pkg-refresh` stacked on `a24f0b1a17` (`harness check branch` PASS).
  - [x] Read `packages/cluster-mesh/packaging.mk` and `packages/cluster-mesh/tests/packaging/prepare.sh`.
- [x] **Lot 1 — Refresh selected packaging fixture for `@sentropic/mcp-platform@0.4.3`**
  - [x] Update `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` line 17 to `"@sentropic/mcp-platform": "0.4.3"`.
  - [x] Produce verified same-PR sibling receipt for `@sentropic/mcp-platform@0.4.3` from the stack bytes (`sha256=56d95363ac90a295b56cc55077de8e063742ee8a6b43283bb6607ce5e625854c`).
  - [x] Run `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json ENV=test-cluster-mesh`.
- [x] **Lot 2 — Run the row 17a gate**
  - [x] `make scope-check ENV=test-cluster-mesh` — PASS (`PASS C2 (sentropic)`).
  - [x] `make test-cluster-mesh SCOPE=tests/packaging/prepare-artifacts.spec.ts ENV=test-cluster-mesh` — PASS (`1 file, 20/20 tests passed`).
  - [x] `make -f packages/cluster-mesh/packaging.mk test-lazy-package ENV=test-cluster-mesh` — PASS (`17 files, 149/149 tests passed`).
  - [x] `make -f packages/cluster-mesh/packaging.mk test-lazy-package SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json ENV=test-cluster-mesh` — PASS (`17 files, 149/149 tests passed`).
  - [x] `make check-no-python ENV=test-cluster-mesh` — PASS (`8/8 tests, ZERO PYTHON OK`).
