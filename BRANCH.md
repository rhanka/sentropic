# SJ Row 19b — 6A-S1a-2 backend migration and durable qualification

## Objective

- [ ] Deliver the backend half of `6A-S1a`: the four generic metamodel keys round-trip on the SQLite and real Postgres backends of `engram-memory`, both backends reject a `lineage = 'track'` record overwrite without its `sentropic.track` authority witness, and crash-window recovery plus single-use `elicitation_ref` replay refusal hold on the durable workflow stores (`SqliteMemoryWorkflowStoreV1`, `PostgresMemoryWorkflowStoreV1`), with the frozen v1/C6 identities intact.

## Scope / Guardrails

- [x] Build in `tmp/sj-row19b` on `feat/sj-row19b-binding-v2-backends`, from `origin/main` right after PR #1118 (row 19).
- [x] Follow plan10 row 19b (6A-S1a-2, backend half of `S6A:747` t1). Limit the change to the allowed paths below. Verification sets `V-S`, `V-S-CM`.
- [x] Depends on row 19: reuse its exports (`MEMORY_METAMODEL_KEY_FAMILIES`, key formats, `parseMemoryMetamodelRecordKey`); the pinned metamodel digest and the frozen C6 declaration are not modified.
- [x] The migration number is `003` (the next free number at branch start: `001-projections.sql`, `002-host-ledger.sql`).
- [x] No Python, no secret, no legacy fallback, no push, no PR; commits stay at ~150 lines or below.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/cluster-mesh/assets/storage/postgres/engram-memory/003-metamodel-records.sql` (new)
  - [x] `packages/cluster-mesh/assets/storage/postgres/engram-memory/manifest.json` (BR19b-EX1: one additive registry entry for 003; required inventory companion of the new asset — `loadPgAssets` reads it)
  - [x] `packages/cluster-mesh/src/engram-memory/neutral-handle.ts`
  - [x] `packages/cluster-mesh/src/engram-memory/sqlite.ts`
  - [x] `packages/cluster-mesh/src/engram-memory/postgres.ts`
  - [x] `packages/cluster-mesh/tests/engram-memory/l5-v2-binding-and-qualification.spec.ts`
  - [x] `packages/cluster-mesh/tests/engram-memory/postgres-registration.spec.ts` (BR19b-EX2: only the two tail lines 12 and 18 move to 003)
  - [x] `packages/cluster-mesh/tests/storage/postgres-memory-l5.spec.ts` (BR19b-EX3: new, row 19b enrolment in the CI postgres lane)
  - [x] `packages/cluster-mesh/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
  - [x] **Version-rule exception (named, declared from the first commit)** — same pattern as PR #1118 (commits `393601cddf`, `ff48068851`, `95b9059b8d`)
  - [x] `packages/cluster-mesh/CHANGELOG.md` (0.28.3 entry)
  - [x] `api/package-lock.json` (only through `make lock-api ENV=test-sj-row19b`)
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (only through `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-sj-row19b`)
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

- [x] Version rule exception (`0.28.3`): this row changes `packages/cluster-mesh/src/**`, so the published-package version check requires a bump from `0.28.2`. The plan row lists only the eight implementation files; the changelog, API lock and packaging fixture are the version companions, authorized by the commissioning message as the PR #1118 pattern (a named exception of the version rule, declared from the first commit). Reason: keep the hosted check, the API lock and the frozen-registry fixture install consistent with the candidate. Impact: version bytes only, no sources. Rollback: `git checkout origin/main -- packages/cluster-mesh/CHANGELOG.md api/package-lock.json packages/cluster-mesh/tests/packaging/fixtures/selected/*` together with the version commit.
- [x] BR19b-EX1 — Migration registry (`assets/storage/postgres/engram-memory/manifest.json`): the plan row names the new asset `003-metamodel-records.sql`; `loadPgAssets({ memory: true })` loads memory migrations only through this registry, so the required persistent companion of the new asset is its registry entry. Rationale: without the entry the pg lane never applies 003. Impact: one additive entry (order 3, `fromVersion` 2 to `toVersion` 3, `requires` 002, checksum computed from the file by the repo tooling or a make target, never typed by hand); no other file. Rollback: revert with the migration commit.
- [x] BR19b-EX2 — Frozen registration tail (`packages/cluster-mesh/tests/engram-memory/postgres-registration.spec.ts`): the frozen registration suite pins the 002 tail and breaks the moment 003 lands. Rationale: any new migration moves `assets.at(-1)`, no design alternative avoids it. Impact: only the two tail lines (12 and 18) move to 003; no other line. Rollback: revert with the migration commit.
- [x] BR19b-EX3 — Postgres lane enrolment (`packages/cluster-mesh/tests/storage/postgres-memory-l5.spec.ts`, new): plan row 19b demands "no backend case may skip"; no CI lane on a `main` PR runs `tests/engram-memory/l5-*` with `CM_PG_URL` (`Makefile` and `.github/workflows/**` are forbidden paths); the repository already enrols memory Postgres suites under the `tests/storage/postgres-` prefix (`tests/storage/postgres-memory.spec.ts`). Impact: one new test-only file; the `postgres` lane runs the l5 cases through it, no source change, no lane definition change. Rollback: delete the file; the lanes return to their current inventory.
- [x] Round-3 decisions (fix round 3 of PR #1119, `DESIGN-r3.md`): OD1-A — no in-place overwrite of a Track-controlled record in row 19b; a witnessed different-bytes write passes the guard and storage refuses it (`digest-conflict`) on both backends, the incumbent bytes stay, and the error is never swallowed (engram row 3 stages the `proposed` conflict candidate: plan/10 row 3, `SPEC_ENGRAM_METAMODEL_AND_LINEAGE_REGISTRY.md:867`). OD3(a) — keep the `INVALID_SCHEMA` refusal of a second, different `elicitation_ref` outside `pending_confirmation`. OD3(b) — canonical u64 generation format plus non-regression against the stored value; no fencing against the host's active generation. OD4-A — record-only SQLite port with explicit refusals and a persisted commit sequence; kernel delegation is the G1d follow-up row.
- [x] Round-3 waiver (review finding 8): Commit `1aa0e4c5e6` (178+/2-) exceeds the 150-line guide; conductor waiver: history is not rewritten, to keep the RED chain.
- [x] N1 (round 3, in scope): reservations carry `audit_id` (OpaqueRef, `reservation-audit:${reservation_ref}`) and `execution_generation` `'0'`; the projector supplies the audit id and the store refuses an empty one.
- [x] N2 (round 3, builder check): after the Postgres workflow stores create their tables at run time, `host.open()` must still resolve; a refusal stops the row and the tables move to a migration asset (new scope question).
- [x] Round-3 gate finding (full-package lane): the row-19b qualification case drives two real engines, the witness matrix and both workflow stores in one `it`; its quiet runtime (~2.2s scoped) sits within 2.3x of vitest's 5s default, which the sequential full-package lane exceeded on the loaded shared host (two gate runs timed out at 5000ms; an untouched identity test timed out in one of them, confirming host-load noise). Fix: explicit `60_000` per-test budget, the established heavy-storage pattern (`postgres-instance-multiprocess.spec.ts`, `sqlite-fenced-outbox-profiles.spec.ts`). No assertion changed.

## AI Flaky tests

- [x] None expected: deterministic kernels, real SQLite lanes, one real Postgres lane (`CM_PG_URL`), no network, no model calls. The Postgres sub-case runs in the dedicated `cluster-mesh-pg-test` lane which always provides `CM_PG_URL`; no backend case is skipped inside the lane that owns it.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [x] Rationale: single-package backend row, one spec file, one CI cycle; shares the cluster-mesh serial queue.

## UAT Management (in orchestration context)

- [x] No UI surface; no UAT.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/sj-row19b-binding-v2-backends` and clean tree; read plan10 row 19b, `S6A:747`, the commissioning rules and PR #1118.
  - [x] Confirm the next free migration number (`003`) and the version decision (`0.28.2` → `0.28.3`).
- [x] **Lot 1 — RED**
  - [x] Add the exact RED case «the four generic keys round-trip on SQLite and real Postgres; both backends reject a track-lineage overwrite without its authority witness; crash-window recovery and single-use elicitation_ref replay refusal hold» to `l5-v2-binding-and-qualification.spec.ts`; capture RED evidence; commit. RED evidence (scoped `make test-cluster-mesh`, SQLite lane): `TypeError: createMemorySqliteNeutralAssembly is not a function`, 1 failed / 3 passed — the row-19 cases stay green.
- [ ] **Lot 2 — GREEN backends**
  - [x] `neutral-handle.ts`: dual-backend generalization (`backend: 'sqlite' | 'postgres'`, default `postgres`) with the pre-kernel track-overwrite guard on `apply`.
  - [x] `sqlite.ts`: SQLite record store, record port, neutral assembly wiring and `SqliteMemoryWorkflowStoreV1` over the row-18 `SqliteKernel` (track guard runs in the neutral handle).
  - [x] `postgres.ts`: track-control witness validation wrapping `validateMemoryPgEffects` and `PostgresMemoryWorkflowStoreV1`.
  - [x] `003-metamodel-records.sql` + registry entry: the additive `(scope_key, lineage, template_id, template_version, template_digest_sha256, record_id)` compound index.
- [x] **Lot 3 — Version and fixtures**
  - [x] Bump `cluster-mesh` `0.28.2` → `0.28.3` (`packages/cluster-mesh/package.json` + root `package-lock.json` + `CHANGELOG.md`).
  - [x] `make lock-api ENV=test-sj-row19b`.
  - [x] `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-sj-row19b`.
- [x] **Lot 4 — Gate (ENV last)**
  - [x] `make scope-check ENV=test-cluster-mesh` — PASS C2.
  - [x] `make test-cluster-mesh SCOPE="tests/engram-memory/l5-v2-binding-and-qualification.spec.ts" ENV=test-cluster-mesh` — 4/4 (SQLite lane).
  - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE="tests/engram-memory/l5-v2-binding-and-qualification.spec.ts" ENV=test-cluster-mesh` — 4/4 (SQLite + real Postgres).
  - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-down ENV=test-cluster-mesh` — after every pg run.
  - [x] `make typecheck-cluster-mesh ENV=test-cluster-mesh` — clean (both tsconfigs).
  - [x] `make memory-mcp-qualify E2_LOCK=/tmp/sentropic-docker.lock ENV=test-memory-mcp` — exit 0, compose down.
  - [x] `make pack-cluster-mesh ENV=test-cluster-mesh` — PASS 0.28.3.
  - [x] `make check-no-python ENV=test-cluster-mesh` — ZERO PYTHON OK.
  - [x] Frozen v1 suites: `contract-vectors` 17/17, `registration` 2/2 (real pg), `binding-compatibility` 13/13. Full package: 219 files, 2098 passed, 0 failed.
- [ ] **Lot 5 — Round 3 (PR #1119 review, `DESIGN-r3.md`)**
  - [x] RED: shared `trackRule` witness matrix, direct storage path, kernel snapshot read-backs (commit 2).
  - [x] RED: transact semantics cases and SQLite record-port refusals (commit 3). Round 4 isolates the three unsupported-read assertions and confirms each fails against the pre-fix SQLite port.
  - [x] RED: workflow transition refusals, N1 audit ids, N2 re-open check (commit 4).
  - [x] Fix: single-run neutral `transact` with only the track guard (commit 5).
  - [x] Fix: track incumbents compared by bytes; dead registration backstop removed (commit 6).
  - [x] Fix: SQLite record-only port — refusals, immutability, persisted commit sequence (commit 7).
  - [x] Round 4: roll back SQLite on a caught storage refusal and compare replay bytes by field. Exercise both cases on SQLite and Postgres.
  - [x] Fix: workflow transitions on legal predecessors, full session binding, N1 (commits 8a/8b). Round 4 covers OD3(b) with a stored generation greater than the claimed one on both backends.
  - [x] Enrol the l5 suite in the CI postgres lane (BR19b-EX3, commit 9); changelog alignment (commit 10).
  - [ ] Full gate re-run, both backends, no skip; `BRANCH.md` removal after green head CI (commit 11).
