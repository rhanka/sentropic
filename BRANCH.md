# Fix: memory C1 review follow-ups 2, 3 and 5

## Objective
Close Ember's C1 review follow-ups for `@sentropic/cluster-mesh`: the host
binding registry must be visible to every installed copy of the package, the
declared Node range must match the SQLite floor the engine actually refuses
below, and a non-object `call.meta` must be a coded refusal instead of an
uncoded `TypeError`.

## Scope / Guardrails
- Scope limited to the memory host adapter, the SQLite open guard, the package
  manifest and the tests that pin them.
- Make-only workflow, no direct Docker commands, no `npx`, no Python.
- Branch development happens in this clone on `fix/memory-c1-followups`,
  stacked on `fix/memory-ingest-mandate-scope` (PR #1235, itself stacked on
  #1226). The base commit is `34cc0a3b`.
- Initial tests used `API_PORT=9211 UI_PORT=5411 MAILDEV_UI_PORT=1211 ENV=test-mem-followups`.
- Review fixes use `nice -n 19 make` with `API_PORT=9261 UI_PORT=5461 MAILDEV_UI_PORT=1261 ENV=test-mem-final`.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/src/memory/host-adapter.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/storage/sqlite/engine.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/tests/engram-memory/h2a-host-adapter.spec.ts`
  - `packages/cluster-mesh/tests/engram-memory/sqlite-driver-injection.spec.ts`
  - `packages/cluster-mesh/tests/session-archive/surface.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `package-lock.json`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `packages/cluster-mesh/src/memory/session-binding.ts`
  - `packages/cluster-mesh/src/engram-memory/**`
  - `api/package-lock.json`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql` (max 1 file)
- **Exception process**:
  - Declare exception ID `BRC1F-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `attention`: PR #1235 (`fix/memory-ingest-mandate-scope`) is open; this branch
  is stacked on it and adds only findings 2, 3 and 5 of the C1 review.
- `attention`: the container lane runs `node:24-bookworm-slim` (v24.24.0, SQLite
  3.54.1), so the engine floor is satisfied in every gate; the host Node
  v22.22.1 (SQLite 3.46.1) is refused, as the aligned `engines` range now says.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - Capture explicit user sign-off before merge.
- Owner sign-off remains pending for the local timeout in `refuses SQLite commits after
  the ownership row moves, without partial persist` in
  `packages/cluster-mesh/tests/storage/instance-ownership.spec.ts` timed out at 5000 ms
  (`make test-cluster-mesh SCOPE=tests/storage/instance-ownership.spec.ts ... ENV=test-mem-followups`)
  while the host load average was 34-36, and passed on the very same commit and command
  (10 passed, 1.02 s). The base commit shows the same load sensitivity. No test timeout
  was amended.
- On `test-mem-final` that case passed in 2921 ms. The same run timed out in
  `isolates the writer lock from foreign caller fd closes` at the unchanged
  5000 ms limit. On rerun the writer lock passed in 1889 ms while ownership
  loss, persistence rollback and the prepared read timed out under load.
  No timeout is an approved exception.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: three review follow-ups in one package surface, one final test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm the base commit (`34cc0a3b`, head of `fix/memory-ingest-mandate-scope`).
  - [x] Read the flagged code: `host-adapter.ts`, `engine.ts`, the engines range.
  - [x] Confirm command style: `make ... API_PORT=9211 UI_PORT=5411 MAILDEV_UI_PORT=1211 ENV=test-mem-followups`.
  - [x] Read Node 24's own release data: v24.15.0 bundles SQLite 3.51.3, v24.14.1 and v24.14.0 bundle 3.51.2.

- [x] **Lot 1 — Finding 5: a non-object `call.meta` is a coded refusal**
  - [x] Red first: `resolveSession`, `callTool` and `ingest` answer `memory_session_carrier_invalid` for a `meta` that is not a record. Red showed the uncoded `TypeError` at `host-adapter.ts:261`.
  - [x] Guard `call.meta` as a record before reading the session key.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/engram-memory/h2a-host-adapter.spec.ts ...` — 9 passed.

- [x] **Lot 2 — Finding 2: one host binding registry per process**
  - [x] Red first: two module instances of the package share one binding namespace; a poisoned global slot refuses. Red showed `memory_host_unbound` across copies.
  - [x] Move the bindings to a process-global registry under a versioned `Symbol.for(...)`, fail-closed.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/engram-memory/h2a-host-adapter.spec.ts ...` — 9 passed.

- [x] **Lot 3 — Finding 3: the engines range matches the real floor**
  - [x] Red first: the manifest range, the SQLite floor and the refusal message name the same Node release.
  - [x] Declare `engines.node` as `>=24.15.0 <25.0.0 || >=25.9.0` and name those releases in the open refusal.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/engram-memory/sqlite-driver-injection.spec.ts ...` — 7 passed.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/session-archive ...` — 170 passed.

- [x] **Lot 4 — Release and publication**
  - [x] Bump `packages/cluster-mesh` and the registry entry publisher version.
  - [x] Push the branch and open the PR against `main`.

- [x] **Lot 5 — Hydrogen review on #1238**
  - [x] Freeze the registry, require own data fields and refuse non-callable entries at registration and lookup.
  - [x] Reproduce both defects in `tests/engram-memory/h2a-host-adapter.spec.ts` before the fix.
  - [x] Move the runtime change to 0.31.0 and align the publisher and tarball fixtures. The registry reported 0.30.18 before the bump.
  - [x] Verify the adapter and registry entry (13 passed), SQLite driver (7 passed) and packaging (20 passed).
  - [x] Verify the final isolated rerun (10 SQLite ownership cases, 17 PostgreSQL closing cases and one removal case), types and lint on faae5b6d7.
  - [x] Merge #1235 at 9be33d4cb and preserve the 0.31.0 runtime and registry fixes.
