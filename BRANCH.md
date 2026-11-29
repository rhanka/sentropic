# Feature: Platform stack rows 15-17b (mcp-platform 0.4.3, v2 projection, session binding, P1 re-pin)

## Objective

- [x] Re-pin the `MCP-L5` P1 pre-candidate qualification closure on `@sentropic/mcp-platform@0.4.3` and `@sentropic/mcp-broker@0.1.0` (`^0.4.3`, `"private": true`), and declare the aggregate union scope for rows 15, 15b, 16, 17, 17a, and 17b before opening the single stack PR against `main`.

## Scope / Guardrails

- [x] Build row 17b (`P1-RP`) in `tmp/sj-row17b` on `feat/sj-row17b-p1-repin`, stacked on row 17a head `f63544c54d940f99c566b89d31da05a01d066e00` (`origin/main` base `d6b9fb24d26504fae574523302a46c4fd05e7fbf`).
- [x] Keep `@sentropic/mcp-platform` at `0.4.3` and `@sentropic/mcp-broker` at `0.1.0` with `"private": true` per row 16 conductor decision.
- [x] Follow `plan/10` Row 17b (`P1-RP`), PD-26, and the `P1 rotation procedure` with verification sets `V-S` and `V-S-P1`; all Make targets pass `ENV=test-mcp-platform` or `ENV=test-memory-mcp` last.
- [x] Declare the union of all changed paths across rows 15, 15b, 16, 17, 17a, and 17b (29 changed/new paths + 2 byte-identical retained history files) while keeping every individual lot within at most 12 files.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `BRANCH.md`
  - [x] `package-lock.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/mcp-broker/package.json`
  - [x] `packages/mcp-broker/tests/memory-v2-projection.spec.ts`
  - [x] `packages/mcp-platform/README.md`
  - [x] `packages/mcp-platform/etc/mcp-platform-memory.api.md`
  - [x] `packages/mcp-platform/etc/mcp-wire.api.md`
  - [x] `packages/mcp-platform/package.json`
  - [x] `packages/mcp-platform/src/memory/context-projection.ts`
  - [x] `packages/mcp-platform/src/memory/context-validation.ts`
  - [x] `packages/mcp-platform/src/memory/contracts.ts`
  - [x] `packages/mcp-platform/src/memory/frozen-context.ts`
  - [x] `packages/mcp-platform/src/memory/index.ts`
  - [x] `packages/mcp-platform/src/memory/invocation-context.ts`
  - [x] `packages/mcp-platform/src/tool-configuration.ts`
  - [x] `packages/mcp-platform/src/transport/bridge-kernel.ts`
  - [x] `packages/mcp-platform/src/transport/bridge.ts`
  - [x] `packages/mcp-platform/tests/fixtures/native-wire-server.mjs`
  - [x] `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`
  - [x] `packages/mcp-platform/tests/memory-session-binding-v2.spec.ts`
  - [x] `packages/mcp-platform/tests/tool-configuration.test.ts`
  - [x] `tools/memory-mcp-l5/exports-v1.json`
  - [x] `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json`
  - [x] `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json.sha256`
  - [x] `tools/memory-mcp-l5/artifacts/history/5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a.json`
  - [x] `tools/memory-mcp-l5/artifacts/history/5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a.json.sha256`
  - [x] `tools/memory-mcp-l5/artifacts/lock-snapshots/5ec470732d82ae8492d5d8cc41f8a600ec0318f4fd31c98f6a1b4a68329911b6.package-lock.json`
  - [x] `tools/memory-mcp-l5/artifacts/archives/sentropic-mcp-platform-0.4.3-8e49a07a56fa32d12af57030f09140078007c3b55ed0015ca82f60a4145ccd6b.tgz`
  - [x] `tools/memory-mcp-l5/artifacts/archives/sentropic-mcp-broker-0.1.0-a105394d6a5bf71b6a5e01cd51be2c56adcee8d6e619e3cf7e541bf1c470d74e.tgz`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [x] `BR15-EX1` (Row 15): approved scope amendment for `packages/mcp-platform/src/tool-configuration.ts`, `packages/mcp-platform/tests/tool-configuration.test.ts`, `packages/mcp-platform/etc/mcp-wire.api.md`, `packages/mcp-platform/README.md`, and `packages/mcp-platform/tests/fixtures/native-wire-server.mjs` (review `.h2a/reviews/pr1088-opus.md`; rollback restores 0.4.2 wire contract and version literals together).
- [x] `BR10-EX5` (Row 17b, conductor-assigned for `L5-EX1` at `Makefile:5023`): re-pins the `MCP-L5` P1 pre-candidate qualification closure after rows 15–17 (`@sentropic/mcp-platform` 0.4.3, `@sentropic/mcp-broker` `^0.4.3`, updated `exports-v1.json`, `mcp-platform-memory.api.md`, and regenerated `package-lock.json`). Impact: retires manifest `5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a` (preserved byte-for-byte in `history/`), promotes new canonical manifest `5256dc4787996e25aeb1d492ecea22a20de295ae5b9c134cc58b7b00b856fc21`, writes immutable lock snapshot `5ec47073...` and two content-addressed archives. Also note `make lock-root` synced pre-existing workspace versions (`packages/auth-hono` `0.18.2`, `packages/auth-ui` `0.9.2`) and pruned the extraneous optional-peer `node_modules/officeparser@8.2.0` subtree across three `<150`-line commits (`65535b9fb8`, `fc7344740c`, `dc5ac66381`). Rollback: restore the retired `5d4105...` manifest/sidecar to `pre-candidate-manifest.json{,.sha256}` and revert the row 17b commits.
- [x] Row 15 review reconciliations (`.h2a/reviews/sj-row15-15b-carbon.md` A1/A2): row 15 closed green on `8e19c09f1a` (hosted CI run `46214544343`, local `.tmp/rv/sj-row15-fix-full3.log` 40/40 files, 364/364 tests) and PR #1088 is superseded by the aggregate stack PR opened at row 17b.

## AI Flaky tests

- [x] Deterministic package unit, contract, API Extractor, and `MCP-L5` import-graph/packed-closure gates only (`ENV=test-mcp-platform`, `ENV=test-memory-mcp`).

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** stack head (`feat/sj-row17b-p1-repin` over `feat/sj-row17a-pkg-refresh`) delivering the single aggregate P1 PR (`plan/10` PD-26).

## UAT Management (in orchestration context)

- [x] No UI/E2E surface change; package and `MCP-L5` qualification gates verified locally and via hosted `memory-l5-qualification` CI before R-P1.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Per-lot stack ledger (union of rows 15, 15b, 16, 17, 17a, 17b)**
  - [x] Row 15 (`6A-S0a-P1`, `feat/sj-row15-call-context`): parent `d6b9fb24d26504fae574523302a46c4fd05e7fbf`, head `8e19c09f1a829e3cd789b0ef0ab8083517f080ee`, 11/12 changed paths (`BRANCH.md`, `package-lock.json`, `packages/mcp-platform/{README.md,etc/mcp-wire.api.md,package.json,src/tool-configuration.ts,src/transport/bridge-kernel.ts,src/transport/bridge.ts,tests/fixtures/native-wire-server.mjs,tests/memory-call-context-and-v2-claims.spec.ts,tests/tool-configuration.test.ts}`).
  - [x] Row 15b (`6A-S0a-P2`, `feat/sj-row15b-v2-projection`): parent `8e19c09f1a829e3cd789b0ef0ab8083517f080ee`, head `4ce6d180963f6ff5e6a1d99dc901ed0d6d57a043`, 7/12 changed paths (`BRANCH.md`, `packages/mcp-platform/{etc/mcp-platform-memory.api.md,src/memory/context-projection.ts,src/memory/context-validation.ts,src/memory/contracts.ts,src/memory/frozen-context.ts,tests/memory-call-context-and-v2-claims.spec.ts}`).
  - [x] Row 16 (`6A-S0a-B`, `feat/sj-row16-broker-v2`): parent `4ce6d180963f6ff5e6a1d99dc901ed0d6d57a043`, head `a4de79df528015e65f3e0e2754ece3b6aeb09a3a`, 2/12 changed paths (`BRANCH.md`, `packages/mcp-broker/tests/memory-v2-projection.spec.ts`); broker kept `"private": true` at `0.1.0`.
  - [x] Row 17 (`SJ-7a`, `feat/sj-row17-session-binding`): parent `a4de79df528015e65f3e0e2754ece3b6aeb09a3a`, head `a24f0b1a17e8ba80e4eefef83601b1d3f96bd11c`, 10/12 changed paths (`BRANCH.md`, `packages/mcp-platform/{etc/mcp-platform-memory.api.md,src/memory/context-projection.ts,src/memory/context-validation.ts,src/memory/contracts.ts,src/memory/frozen-context.ts,src/memory/index.ts,src/memory/invocation-context.ts,tests/memory-session-binding-v2.spec.ts}`, `tools/memory-mcp-l5/exports-v1.json`).
  - [x] Row 17a (`PKG-R`, `feat/sj-row17a-pkg-refresh`): parent `a24f0b1a17e8ba80e4eefef83601b1d3f96bd11c`, head `f63544c54d940f99c566b89d31da05a01d066e00`, 3/12 changed paths (`BRANCH.md`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`).
  - [x] Row 17b (`P1-RP`, `feat/sj-row17b-p1-repin`): parent `f63544c54d940f99c566b89d31da05a01d066e00`, 10/10 reserved paths (`packages/mcp-broker/package.json`, `package-lock.json`, canonical `pre-candidate-manifest.json{,.sha256}`, retained `history/5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a.json{,.sha256}`, snapshot `5ec47073...`, both archives, `BRANCH.md`).

- [x] **Lot 1 — GUARD baseline, broker dependency pin, and lock regeneration**
  - [x] Verified branch `feat/sj-row17b-p1-repin` (`harness check branch` PASS `C1 (sentropic)`) and live disk `106G` free (>= 20 GiB).
  - [x] GUARD on `f63544c54d`: incumbent `pre-candidate-manifest.json` (`5d4105...`) fails `make memory-l5-verify` (`manifest P1 lock fingerprint mismatch`, exit 2) and `packages/mcp-broker/package.json` holds `^0.4.2` instead of `^0.4.3`.
  - [x] Set `packages/mcp-broker/package.json` dependency `@sentropic/mcp-platform` to literally `^0.4.3`, regenerated `package-lock.json` via `make lock-root ENV=test-mcp-platform`, and committed inputs before packing (`d0ff594b52`, `65535b9fb8`, `fc7344740c`, `dc5ac66381`).

- [x] **Lot 2 — P1 rotation procedure**
  - [x] Preserved retired manifest `5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a` and sidecar in `tools/memory-mcp-l5/artifacts/history/5d4105fed3a3c035b72b163376c7074a703a321d87b1be771391037f0f844f2a.json{,.sha256}` (already retained byte-for-byte).
  - [x] Packed and verified in absent temp destination `tmp/plan10-p1-ZGnP5H` (`make memory-l5-pack STAGE=pre-candidate ARTIFACT_MANIFEST=tmp/plan10-p1-ZGnP5H/pre-candidate-manifest.json ENV=test-mcp-platform`, `make memory-l5-verify ARTIFACT_MANIFEST=tmp/plan10-p1-ZGnP5H/pre-candidate-manifest.json ENV=test-mcp-platform`: `import-graph packed: ok (30 files, 58 edges, manifest 5256dc4787996e25aeb1d492ecea22a20de295ae5b9c134cc58b7b00b856fc21)`).
  - [x] Promoted verified pair to `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json{,.sha256}` (`current`: `5256dc4787996e25aeb1d492ecea22a20de295ae5b9c134cc58b7b00b856fc21`; `snapshot`: `tools/memory-mcp-l5/artifacts/lock-snapshots/5ec470732d82ae8492d5d8cc41f8a600ec0318f4fd31c98f6a1b4a68329911b6.package-lock.json`; `archives`: `tools/memory-mcp-l5/artifacts/archives/sentropic-mcp-platform-0.4.3-8e49a07a56fa32d12af57030f09140078007c3b55ed0015ca82f60a4145ccd6b.tgz` and `tools/memory-mcp-l5/artifacts/archives/sentropic-mcp-broker-0.1.0-a105394d6a5bf71b6a5e01cd51be2c56adcee8d6e619e3cf7e541bf1c470d74e.tgz`).

- [x] **Lot 3 — Aggregate stack qualification gate and PR**
  - [x] `make scope-check SCOPE_BASE=origin/main ENV=test-memory-mcp` — `PASS C2 (sentropic)`.
  - [x] `make memory-l5-gate LOT=1 ARTIFACT_MANIFEST=tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json ENV=test-mcp-platform` — PASS (`memory-l5-verify` `30 files, 58 edges, manifest 5256dc47...`, `typecheck-mcp-platform`, `typecheck-mcp-broker`, `memory-l5-lint` `50 files, 109 edges`, `memory-l5-tooling` `12/12 files, 104/104 tests`, `memory-l5-test LOT=1`: `115+3+4+3` platform + `68` broker tests passed).
  - [x] `make memory-l5-lint ENV=test-mcp-platform` — `import-graph: ok (50 files, 109 edges)`.
  - [x] `make check-no-python ENV=test-mcp-platform` — `8/8` tests pass, `ZERO PYTHON OK`.
  - [ ] Push `feat/sj-row17b-p1-repin`, open aggregate PR against `main` (superseding PR #1088), and watch `gh pr checks <n> --watch` until green including `memory-l5-qualification`.
