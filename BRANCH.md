# Feature: SQLite journal in rows (memory lane A6)

## Objective
The SQLite journal of `@sentropic/cluster-mesh` holds one year of events within a constant write time, and no longer declares itself lost when `/proc/locks` omits a lock that is held.

## Scope / Guardrails
- Scope limited to the SQLite scope persistence of `packages/cluster-mesh` and its tests.
- No API, UI or E2E change, no migration under `api/drizzle/`, no compose service, no port.
- Make-only workflow, no direct Docker commands; `DOCKER_CONTEXT=kiri`; one container suite at a time, each with a time limit.
- `ENV=test-memory-sqlite-rows` as the last argument of every `make` command; never `ENV=dev`.
- Baseline `origin/main` `790290b3b`. No PR from this branch: lane A5 integrates the lots.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/storage/sqlite/backend.ts`
  - `packages/cluster-mesh/src/storage/sqlite/schema.ts`
  - `packages/cluster-mesh/src/storage/sqlite/purge.ts`
  - `packages/cluster-mesh/src/storage/sqlite/scope-rows.ts`
  - `packages/cluster-mesh/src/storage/sqlite/engine.ts` (lock check only)
  - `packages/cluster-mesh/src/storage/indexed-tree.ts`
  - `packages/cluster-mesh/src/storage/indexed-map.ts`
  - `packages/cluster-mesh/src/storage/indexed-history.ts`
  - `packages/cluster-mesh/tests/storage/**`
  - `packages/cluster-mesh/tests/memory/r12-access-and-degraded.spec.ts` (table list only)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `package.json`, lockfiles, `CHANGELOG.md`, `.github/workflows/**` (lane A5)
  - `packages/cluster-mesh/src/{memory-host,memory,engram-memory,live,workstation}/**`, `assets/**`, `docs/**`, `README.md`
  - `packages/cluster-mesh/tests/{memory-host,engram-memory,workstation}/**` and the rest of `tests/memory/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/src/storage/sqlite/index.ts` (stop and explain first)
- **Exception process**:
  - Declare exception ID `BRA6-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `attention`: a commit made with an idempotency key keeps its input text beside its receipt, so a purge of the chain left the text in the file. Fixed in `purge.ts`: the kept input is erased, and a replay of a purged commit is refused instead of answered. Every attempt does it, also one that resumes the job of an older version. A job that an older version already recorded as `erased` is not opened again.
- `attention`: the whole state stays resident while the service runs, as before, so memory is of the order of the bytes stored. Measured for 50,000 events: a file of 133 MiB, and 372 to 534 MiB for the test process, which also built that state to seed the file. No ceiling is asserted.
- `attention`: the package version bump asked by `enforce-package-bump` belongs to lane A5.

## AI Flaky tests
- N-A: no test calls a model.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: lane A5 cherry-picks this lot into `feat/memory-host`.

## UAT Management (in orchestration context)
- N-A: no user surface changes here; the owner acceptance runs on the integrated branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the A6 brief and its two corrections (lock check, loading order).
  - [x] Confirm clone, branch, ENV and make targets.
  - [x] List the users of the backend: `src/session-db/open.ts`, `src/engram-memory/sqlite.ts`, `src/live/sqlite.ts`.
  - [x] Measure the time per event of the current code at several sizes.

- [ ] **Lot 1 — One row per record**
  - [x] Comparison of two indexed roots that skips shared subtrees.
  - [x] Table `cm_scope_rows`, writer, reader, refusal of malformed rows.
  - [x] Backend: flush of the changes only, no transaction without a change, undo without JSON, conversion of version 1 files.
  - [x] Physical disposal publishes a new root, and erases the input kept by keyed commits.
  - [x] Lock list read again before a loss is declared.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh ENV=test-memory-sqlite-rows`
    - [x] `make lint-cluster-mesh ENV=test-memory-sqlite-rows`
    - [ ] **Package tests** (`make test-cluster-mesh SCOPE=<file> ENV=test-memory-sqlite-rows`)
      - [x] New: `tests/storage/indexed-changes.spec.ts`
      - [x] New: `tests/storage/sqlite-scope-rows.spec.ts`
      - [x] New: `tests/storage/sqlite-scope-migration.spec.ts`
      - [x] New: `tests/storage/sqlite-volume.spec.ts`
      - [x] New: `tests/storage/sqlite-lock-check.spec.ts`
      - [ ] Updated: `tests/storage/sqlite-crashes.spec.ts` (death in the pre-commit check)
      - [ ] Updated, helper only: `tests/storage/{instance-ownership,sqlite-admission,sqlite-capabilities,sqlite-s0}.spec.ts`
      - [ ] Updated, table list only: `tests/storage/sqlite-fenced-outbox-profiles.spec.ts`, `tests/memory/r12-access-and-degraded.spec.ts`
      - [ ] Existing, rerun locally: `SCOPE=tests/storage`
      - [ ] Existing, rerun in CI of the integrated branch: `SCOPE=tests/engram-memory`, `SCOPE=tests/memory`, `SCOPE=tests/live`
    - [ ] **API tests**: N-A
    - [ ] **UI tests**: N-A
    - [ ] **E2E tests**: N-A

- [ ] **Lot 2 — Final validation**
  - [x] Re-read the A6 section of the brief for late corrections.
  - [ ] Push the branch and hand over to lane A5.
