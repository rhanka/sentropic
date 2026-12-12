# Feature: Cluster-mesh replay-guard capability (R24, RG1-RG4)

## Objective
Build the native cluster-mesh `replay-guard` capability backed by the existing tenant PostgreSQL (design ruling R24): durable single-use proof consumption across replicas and restarts, with fail-closed freshness, purge and operational controls, plus the public API and conformance helper for the RM-E2 integration on its own branch.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/**` and this `BRANCH.md`.
- Make-only workflow, no direct Docker commands; `ENV=test-replay-guard` passed as the LAST argument of every `make` command.
- No Python; never raise a test timeout; never weaken an assertion.
- RED test first, committed before its fix; commits under 150 lines via `git add <files>` then separately `make commit MSG=...`, with BRANCH.md checkboxes ticked inside each commit.
- PostgreSQL qualification reuses the existing lane `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=<scope> ENV=test-replay-guard`; no new infrastructure.
- Fail closed, never fall back to process memory; no push from this branch.
- All new text in English.
- Worktree: `tmp/cm-replay-guard`, branch `feat/cluster-mesh-replay-guard` from `main`.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - any other package (`packages/<other>/**`)
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- `attention`: five scoped gate attempts failed before any test ran with npm `ETIMEDOUT` in the cold-workspace locked-tools install under swarm registry contention (owner mitigation #827 in host `~/.npmrc`); `tests/storage/cold-workspace.sh` now exports the same `maxsockets=3` inside the container. Impact: test-harness resilience only, no product code change; rollback: revert that commit. FIX1 note: the previously added `fetch_retries=5` was removed (review r1: unjustified extra retry budget, not covered by the owner mitigation).

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single-owner capability lot RG1-RG4 on one branch; RG4's R22 integration itself lives on the RM-E2 branch and only consumes the public API and conformance helper exposed here.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- No UI change in this branch: no UAT checkpoint applies.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/cluster-mesh-replay-guard` in worktree `tmp/cm-replay-guard`, clean tree, no leftover bundle/patch from a previous run.
  - [x] Read `rules/MASTER.md`, `plan/BRANCH_TEMPLATE.md` and the R24 design (§3 capability, §4 ruling text, §5 lots) in full.
  - [x] Confirm the existing real-PostgreSQL lane (`cluster-mesh-pg-test` in `tests/storage/postgres.mk`) and reuse it unchanged.
  - [x] Confirm command style: `make ... <vars> ENV=test-replay-guard` with `ENV` last.
  - [x] Confirm scope: Allowed `packages/cluster-mesh/**` + `BRANCH.md`; Forbidden `Makefile`, `docker-compose*.yml`, any other package.

- [x] **Lot RG1 — Capability contract, schema and mesh assembly**
  - [x] RED: `tests/replay-guard/rg1-contract.spec.ts` (missing guard refuses startup or protected access; duplicate consumption refused; namespace isolation across tenant, mesh, domain and principal).
  - [x] GREEN: `src/replay-guard/` contract, `cm_replay_ledger` schema and PostgreSQL assembly; unregistered domain fails closed.
  - [ ] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-replay-guard`
    - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/replay-guard/rg1-contract.spec.ts ENV=test-replay-guard`

- [x] **Lot RG2 — PostgreSQL concurrency and transaction integration**
  - [x] RED: `tests/replay-guard/rg2-postgres.spec.ts` (two independent replicas, concurrent consumption, process restart, rollback, database outage, ambiguous commit; real PostgreSQL, no mocks).
  - [x] GREEN: transactional consumption (`consumeInTransaction`) composed with the caller's transaction; outage and ambiguous commit fail closed.
  - [ ] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-replay-guard`
    - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/replay-guard/rg2-postgres.spec.ts ENV=test-replay-guard`

- [x] **Lot RG3 — Freshness, purge and operational controls**
  - [x] RED: `tests/replay-guard/rg3-freshness.spec.ts` (future-dated proof retention from the signed acceptance deadline, expiry boundary, clock regression, saturation, purge safety).
  - [x] GREEN: DB-time freshness with signed-deadline expiry, bounded purge that never evicts unexpired entries, saturation refusal, decision metrics.
  - [ ] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-replay-guard`
    - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/replay-guard/rg3-freshness.spec.ts ENV=test-replay-guard`

- [x] **Lot RG4 — Public API and conformance helper for RM-E2**
  - [x] RED: `tests/replay-guard/rg4-conformance.spec.ts` (the conformance helper RM-E2 will call rejects a guard that accepts duplicates and passes a conforming guard).
  - [x] GREEN: package export `./replay-guard`, documented public API, conformance test helper.
  - [ ] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-replay-guard`
    - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/replay-guard/rg4-conformance.spec.ts ENV=test-replay-guard`

- [x] **Lot N — Final validation**
  - [x] `make typecheck-cluster-mesh ENV=test-replay-guard`
  - [x] `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/replay-guard ENV=test-replay-guard`
  - [x] `make check-no-python ENV=test-replay-guard`
  - [x] Bumped `packages/cluster-mesh/package.json` to the next free minor above main and open PRs (0.32.0) with a CHANGELOG entry.
  - [x] Report written to `.tmp/cm-replay/RG-REPORT.md`; worktree clean; no push.

- [ ] **Lot FIX1 — Review r1 closure (9 BLOCKER, MAJOR)**
  - [ ] RED: clock HWM regression, freshness recheck after contention, COMMIT tag, branded tx, DB policy, boundary, quota race, schema readiness, metrics, canonical timestamps, operational controls, conformance.
  - [x] RED-A: rg3 clock regression post-purge, expiry boundary, canonical timestamps, zero margin, non-finite clock.
  - [x] RED-B: rg3 concurrent quota, global capacity, bounded post-commit metrics, periodic purge + histogram.
  - [x] RED-C: rg1 schema readiness verification and database-stored policy divergence.
  - [x] RED-D: rg2 deterministic contention commit/rollback, freshness recheck, restart after pool close.
  - [x] RED-E: rg2 domain-write atomicity and branded transaction enforcement.
  - [x] RED-F: rg2 COMMIT tag verification and ambiguous commit both branches with domain writes.
  - [x] RED-G: rg4 conformance requires cross-replica, reconstructed guard, adapter-issued proofs; process-local fails.
  - [x] GREEN-1: canonical timestamps, positive margin, global-capacity and histogram types.
  - [x] GREEN-2: policy/clock/meta schema, test-only clock seam, fixture cleanup and fresh nonces.
  - [x] GREEN-3: branded transactions, COMMIT-tag verification, post-commit bounded metrics, duration histogram.
  - [x] GREEN-4a: persisted database-clock high-water mark with regression refusal.
  - [x] GREEN-4b: database-stored namespace policy, serialized quotas, freshness rechecks around contention.
  - [x] GREEN-4c: strict purge boundary under clock qualification; snapshot readiness tied to high-water mark.
  - [x] GREEN-5a: schema readiness verifies columns, composite key, index, version and clock qualification.
  - [x] GREEN-5b: periodic purge entry point completing the ReplayGuard interface.
  - [x] GREEN-6: conformance helper requires cross-replica, reconstructed-guard and adapter-issued proofs.
  - [x] GREEN-7: gate fixes — schema-apply refusal tolerated, single-roundtrip contention wait, periodic purge observed via deletion + purgeRuns.
  - [x] GREEN-8: contention tests moved after schema warm-up; JS waiter polling restored (server-side loop too slow under host load).
  - [x] GREEN-9: fewer roundtrips (clock read under lock, read-only rechecks), per-schema apply lock, DELETE-based fixture reset in guard lock order.
  - [x] GREEN: persisted DB-clock high-water mark, test-only clock seam, DB-stored policies, serialized quotas, COMMIT-tag verification, transaction branding.
  - [x] GREEN: schema readiness verification, bounded post-commit metrics, periodic purge + histogram + global capacity + readiness hook.
  - [x] GREEN: deterministic contention tests, restart after pool close, ambiguous commit both branches, strengthened conformance helper.
  - [x] Docs: durability qualification release gate in README; drop fetch_retries mitigation.
  - [x] Lot gate: typecheck, PG replay-guard tests, check-no-python.

- [ ] **Lot FIX2 — Review r2 closure (5 BLOCKER, 4 MAJOR, review §1 PARTIAL rows)**
  - [x] RED-A: rg2 transaction ownership and commit verification (transaction-control SQL, released and rollback-only sessions, swallowed freshness recheck, missing COMMIT tag, failed ROLLBACK, ambiguous-commit accounting).
  - [x] GREEN-A: clock-state initialisation and forward-continuity qualification, freshness refusal forcing rollback, branded transaction boundary, strict COMMIT tag, public clock override removed (test seam lives in `postgres-test.ts`).
  - [x] RED-B: rg1 clock seam and policy divergence, rg3 clock continuity, purge bounds, single flight, failure count, histogram separation.
  - [x] GREEN-B: clock qualification with a transaction-long lock on the clock row, purge bounds + single flight + failure accounting, purge histogram separated from consumption.
  - [x] GREEN-C: readiness write probe in a rolled-back transaction, strict schema verification (types, nullability, every primary key, index, version), `applySchema` releases failed clients, conformance requires distinct replicas.
  - [x] Test harness: rg2 schema warm-up hook, rg1 read-only role privilege for catalogue visibility, fixture cleanup always closes its pool and upserts the clock row.
  - [x] Docs: namespace-policy migration procedure and separated metrics/purge accounting in the README.
  - [ ] Lot gate: typecheck PASS, `check-no-python` PASS, PG lane not reproducible green on this host (foreign load 18-40 on 32 CPUs, WAL fsync waits) — every residual failure is a 5000ms timeout in transaction-heavy specs; no timeout raised, no assertion weakened. Evidence in `tmp/rg-report.md`.

- [x] **Lot FIX3 — Review r3 closure**
  - [x] PostgreSQL RED regressions cover clock reconstruction, session finalization, rollback tags, readiness, purge scheduling, fixture isolation and conformance.
  - [x] Qualified clock samples, owned transaction boundaries, accurate abort and purge accounting, durable readiness, isolated fixtures and post-closure reconstruction.
  - [x] Documented policy cutover for already-purged proofs and the production qualification gate for RG4.
  - [x] Typecheck, scoped PostgreSQL suite (64/64) and zero-Python gate (13/13) passed.

- [ ] **Lot RELEASE — Review r5 release gate**
  - [x] N4: tracked replica teardown regression in rg3 (replica closed by env teardown, close idempotent).
  - [x] N4: fixture tracks replica pools and closes them idempotently at teardown.
  - [x] §4: post-exception session refusal regression in rg2.
  - [x] §4: quoted-comment, dollar-quoting and escape-string cases for `postgres-statement.ts`.
  - [x] Full PostgreSQL suite (`SCOPE=tests/replay-guard`) three runs recorded; no timeout raised, no assertion weakened.
  - [ ] Merge `origin/main` keeping 0.32.0; typecheck and lazy package qualification gates.
