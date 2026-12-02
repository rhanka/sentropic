# SJ Row 19 — 6A-S1a-1 `memory-binding-v2` declarations and C6 inventory

## Objective

- [x] Declare `memory-binding-v2` for `engram-memory` in `cluster-mesh`: the four generic metamodel key families indexed by scope, lineage, template id, version, digest and record id across the four lineages, with a pinned v2 contract manifest, projection acceptance of the new record keys, and the frozen v1/C6 identities intact.

## Scope / Guardrails

- [x] Build in `tmp/sj-row19` on `feat/sj-row19-binding-v2-declarations`, from `origin/main`.
- [x] Follow plan10 row 19 (6A-S1a-1, declaration/projection half of t1). Limit the change to the allowed paths below. Verification sets `V-S`, `V-S-CM`.
- [x] Row 19b (backend half: `003-metamodel-records.sql`, `neutral-handle.ts`, `sqlite.ts`, `postgres.ts`, backend cases) is NOT in this row; the same spec file gains those cases later.
- [x] Delta `S6A-l`: no code change; the class `context_summary` stays.
- [x] v1/C6 identities stay byte-frozen: `MEMORY_CONTRACT_DIGEST`, the v1 fields of `contract-manifest.json`, `neutral-asset-inventory.json` `asset.declarationSha256`, and the emitted declaration bytes are unchanged; the C6 guard at `tests/engram-memory/package-contract.mjs:7-14` stays enabled and its hash is updated only from compiler output.
- [x] Digest pinning: the `memory-binding-v2` contract digest is computed from the compiler output (`memoryDescriptorDigest(memoryMetamodelContractManifest())`), never hand-written.
- [x] No Python, no secret, no legacy fallback; commits stay at ~150 lines or below.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/cluster-mesh/src/engram-memory/neutral-contract.ts` (reserved; no change expected, C6 bytes frozen)
  - [x] `packages/cluster-mesh/src/engram-memory/manifest.ts`
  - [x] `packages/cluster-mesh/src/engram-memory/projection.ts`
  - [x] `packages/cluster-mesh/assets/storage/engram-memory/neutral-asset-inventory.json` (reserved; unchanged this row)
  - [x] `packages/cluster-mesh/contracts/engram-memory-neutral-contract-v1.d.ts` (generated, gitignored; bytes unchanged)
  - [x] `packages/cluster-mesh/assets/storage/engram-memory/contract-manifest.json`
  - [x] `packages/cluster-mesh/tests/engram-memory/l5-v2-binding-and-qualification.spec.ts` (new)
  - [x] `packages/cluster-mesh/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (guard extension, see Feedback Loop)
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (guard extension, see Feedback Loop)
  - [x] `api/package-lock.json` (review finding 1, follows the cluster-mesh pin)
  - [x] `packages/cluster-mesh/CHANGELOG.md` (review finding 2, 0.28.2 release entry)
- [x] **Forbidden Paths (must not change in this branch)**
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception)**
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - None expected this row.
- [x] **Exception process**: declared in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop

- [x] Guard extension (12 files at cap, conductor-authorized): the `0.28.2` version bump trips the selected packaging fixture tuple (`prepare-artifacts.spec.ts` rejects a pack-only bump for a release patch, row 18 precedent `BR90-EX10`/`5bdb019373`). The commissioning message authorizes refreshing it only through `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-sj-row19` (PR #1111 method). Reason: keep the frozen-registry install consistent with the candidate. Impact: fixture lock bytes only. Rollback: `git checkout origin/main -- …/fixtures/selected/*`. No implementation file outside the row-19 list is needed; the RED spec itself needs nothing beyond Allowed.
- [x] Review round 2, api lock sync: `make lock-api` follows the cluster-mesh `0.28.2` pin and also synced two workspace-link version headers that `origin/main`'s `api/package-lock.json` already drifts from its manifests (`../packages/llm-gateway` `0.26.0` → `0.26.1`, `../packages/llm-mesh` `0.38.11` → `0.38.13`; both manifests read the new values on `origin/main`). Reason: hand-reverting the two lines would be a hand-edited lock, which the commissioning message forbids; the target's own convergence wins (PR #1093 precedent: same sync for `auth-hono`/`mcp-platform` headers, CI green). Impact: three version lines in one allowed file; no `resolved`/`integrity` bytes touched. Rollback: `git checkout origin/main -- api/package-lock.json`.

## AI Flaky tests

- [x] None expected: pure declarations, JCS/digest vectors and a fake-session projection drive; no Postgres, no network. The frozen v1 suites (`contract-vectors`, `registration`, `binding-compatibility`) must stay green.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [x] Rationale: single-package declaration row, one spec file, one CI cycle.

## UAT Management (in orchestration context)

- [x] No UI surface; no UAT.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/sj-row19-binding-v2-declarations` and clean tree; read plan row 19, `S6A:747`, commissioning rules, row 18 precedent.
  - [x] Confirm the 10 allowed paths, the 2-file fixture guard extension, and the version rule (npm `0.28.1` → `0.28.2`).
- [x] **Lot 1 — RED**
  - [x] Add `l5-v2-binding-and-qualification.spec.ts` with the exact RED case «the four generic metamodel keys index by scope, lineage, template id, version, digest and record id across the four lineages»; capture RED evidence; commit.
- [x] **Lot 2 — GREEN declarations**
  - [x] `manifest.ts`: `memory-binding-v2` contract version, key families, lineages, key formats, index, `memoryMetamodelContractManifest()`, pinned digest + check.
  - [x] `projection.ts`: `parseMemoryMetamodelRecordKey()` plus record acceptance with malformed-key refusal; v1 keys unchanged.
  - [x] Pin the v2 digest from compiler output; add the `metamodelContract` section to `contract-manifest.json`; add the GUARD cases to the spec.
- [x] **Lot 3 — Version and fixture**
  - [x] Bump `cluster-mesh` `0.28.1` → `0.28.2` (`packages/cluster-mesh/package.json` + root `package-lock.json`).
  - [x] Refresh the selected packaging fixture through `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-sj-row19`.
  - [x] Fixture recovery (row 18 precedent): the first refresh hit the known `mcp-platform` EINTEGRITY (`X+N15z` vs `0ZNXR`); rebuilt the sibling fresh with `make build-mcp-platform ENV=test-cluster-mesh` and re-ran the refresh — no hand-edited hashes.
- [x] **Lot 4 — Gate**
  - [x] `make scope-check ENV=test-cluster-mesh` — PASS C2 (sentropic)
  - [x] `make test-cluster-mesh SCOPE="tests/engram-memory/l5-v2-binding-and-qualification.spec.ts" ENV=test-cluster-mesh` — PASS, 3 tests / 0 skips
  - [x] `make typecheck-cluster-mesh ENV=test-cluster-mesh` — PASS (both tsconfigs)
  - [x] `make pack-cluster-mesh ENV=test-cluster-mesh` — PASS `@sentropic/cluster-mesh@0.28.2` sha256=cf235d0fbfe113e5ac816199e1a15c4915be9761f2e233e8f45cad5adf7549eb (C6 guard green, declaration bytes unchanged; re-run after findings 2-4)
  - [x] `make check-no-python ENV=test-cluster-mesh` — PASS (0 unexcused)
  - [x] Frozen v1 suites stay green: `contract-vectors.spec.ts` 17 passed, `registration.spec.ts` 9 passed, `binding-compatibility.spec.ts` 13 passed.
- [x] **Lot 5 — Review round 2 (PR #1118, `pr1118-wonder`)**
  - [x] Finding 1: `api/package-lock.json` follows the `0.28.2` pin through `make lock-api ENV=test-sj-row19` (PR #1111 precedent `09224adee6`); the target's own header sync is recorded in Feedback Loop.
  - [x] Finding 2: `packages/cluster-mesh/CHANGELOG.md` gains the `## 0.28.2` entry (four metamodel key families, pinned `metamodelContract` section, projection acceptance with v1 frozen, fixture refresh through the make target), following the `0.28.1` entry style.
  - [x] Finding 3: `manifest.ts` runs `checkMemoryMetamodelContractDigest()` at import so a digest drift fails fast; existing spec plus frozen v1 suites stay green.
  - [x] Finding 4: `projection.ts` wraps the record-key parse so non-JSON keys refuse with `unknown memory record key` and zero writes; one spec case covers it.
