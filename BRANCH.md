# Feature: Memory recall block (lot A2)

## Objective
Give a CLI, at session start and after compaction, one block of at most 7,500 bytes: open objectives and pending decisions read live from Track, the owner's latest instructions word for word, running lanes, then the last answers.

## Scope / Guardrails
- Scope limited to the recall reader, its view, the Track and lanes slices, and the service seam that joins them.
- No migration, no compose service, no port.
- Make-only workflow, no direct Docker commands.
- Development happens in the isolated clone `tmp/clones/memory-host-recall`.
- Tests run with `ENV=test-memory-host-recall`, never on root `dev`; synthetic data and temporary folders only.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- The set of CLIs is open: no exhaustive switch and no record keyed by CLI (owner, 21/12).
- Retention is a parameter, 365 days by default; nothing older is scanned or indexed (owner, 21/12).
- Host-neutral modules: no global state, no assumption about process, socket or folder names (owner, 21/12).
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/memory/journal-reader.ts`
  - `packages/cluster-mesh/src/memory/recall-line.ts`
  - `packages/cluster-mesh/src/memory/recall-view.ts`
  - `packages/cluster-mesh/src/memory/service.ts`
  - `packages/cluster-mesh/src/memory-host/track-slice.ts`
  - `packages/cluster-mesh/src/memory-host/lanes-slice.ts`
  - `packages/cluster-mesh/src/engram-memory/session-front.ts`
  - `packages/cluster-mesh/tests/memory/journal-fixture.ts`
  - `packages/cluster-mesh/tests/memory/journal-reader.spec.ts`
  - `packages/cluster-mesh/tests/memory/recall-view.spec.ts`
  - `packages/cluster-mesh/tests/memory/turn-and-event.spec.ts`
  - `packages/cluster-mesh/src/memory/kernel-bindings.ts`
  - `packages/cluster-mesh/src/memory/access-port.ts` (one re-export)
  - `packages/cluster-mesh/tests/memory-host/track-slice.spec.ts`
  - `packages/cluster-mesh/tests/memory-host/lanes-slice.spec.ts`
  - `packages/cluster-mesh/tests/engram-memory/closing.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/workflows/**`
  - `package.json`, `package-lock.json` and every other manifest or lockfile
  - `packages/cluster-mesh/src/workstation/local/**`
  - `packages/cluster-mesh/src/memory-host/wire.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/src/memory-host/cli.ts` (not touched: left to lot A5)
- **Exception process**:
  - Declare exception ID `BRA2-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `attention`: `cli.ts` (`recall` command) belongs to lot A5, which receives the exact patch in the lane report.
- `attention`: engram exports no text screen; the host must pass one, otherwise text of another session stays a reference.
- `attention`: engram classifies a reader as authorised only with `reader_model_ref`; the enrolment act must supply it.

## AI Flaky tests
- Not applicable: no AI call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: lot A5 integrates the lots and opens the single PR.

## UAT Management (in orchestration context)
- **Mono-branch**: no UAT on this lot; the owner acceptance runs after publication, on the integrated service.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the memory plan and the engram 0.36.0 contracts.
  - [x] Confirm the clone, the branch and the baseline `790290b3b`.
  - [x] Confirm command style: `make ... ENV=test-memory-host-recall` with `ENV` last.

- [x] **Lot 1 — Journal reader and recall view**
  - [x] Store the verified role beside each session-front event.
  - [x] Index the journal once, update it per event, bound it by age and count.
  - [x] Render the block with engram's exported decision function.
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-memory-host-recall`
    - [x] `make lint-cluster-mesh ENV=test-memory-host-recall`
    - [x] **API tests**: N-A, no file under `api/`
    - [x] **UI tests**: N-A, no file under `ui/`
    - [x] **E2E tests**: N-A, no file under `e2e/`
    - [x] **Package tests**
      - [x] New `tests/memory/journal-reader.spec.ts`
      - [x] New `tests/memory/recall-view.spec.ts`
      - [x] `make test-cluster-mesh SCOPE=tests/memory/ ENV=test-memory-host-recall`

- [x] **Lot 2 — Live slices**
  - [x] Track slice: read-only, bounded in time, unknown when it cannot be read.
  - [x] Lanes slice: this workspace only, no state for a dead supervisor.
  - [x] Lot gate:
    - [x] New `tests/memory-host/track-slice.spec.ts`
    - [x] New `tests/memory-host/lanes-slice.spec.ts`
    - [x] `make test-cluster-mesh SCOPE=tests/memory-host ENV=test-memory-host-recall`

- [ ] **Lot 3 — Service seam**
  - [x] Optional `recall` option, empty by default, and `service.recall(session, authority, readerFacts)`.
  - [x] Lot gate:
    - [x] Updated `tests/engram-memory/closing.spec.ts` (written by one CLI, service restarted, read by another)
    - [x] Existing, rerun: `tests/memory/r12-access-and-degraded.spec.ts`, `tests/session-binding.spec.ts`
    - [ ] `tests/packaging/memory-service.spec.ts`: skipped outside `make -f packages/cluster-mesh/packaging.mk test-lazy-package`; left to lot A5 and CI
    - [x] `make test-cluster-mesh SCOPE=tests/engram-memory/closing.spec.ts ENV=test-memory-host-recall`

- [x] **Lot 4 — One commit per turn (designer ruling I5)**
  - [x] The session turn and the event that cites it are one transaction; a refused event writes no turn.
  - [x] A recall writes nothing: the caller of a session is checked by a read.
  - [x] Each recall source has 800 ms, inside the 1,000 ms the host gives the whole recall.
  - [x] Lot gate:
    - [x] New `tests/memory/turn-and-event.spec.ts`
    - [x] Updated `tests/memory/recall-view.spec.ts`
    - [x] Typecheck, lint, `closing.spec.ts` and `h2a-host-adapter.spec.ts` rerun on this lot

- [x] **Lot 5 — Review corrections (review of `625cca6fd`)**
  - [x] I1: every accepted event reaches the index, on both recording paths, duplicates included.
  - [x] I2: each journal list says how many turns it leaves out; the closing part says what the index does not cover; its counts are about the lines shown.
  - [x] I3: unused room goes to the open objectives first, then to the other parts that left items out.
  - [x] M1: a malformed event is skipped alone and counted.
  - [x] M2: the store says why it differs from engram's rule F-02.
  - [x] M3: no source waits more than 800 ms, and Track ends with its whole process group.
  - [x] M4: only known states are shown; rows of another workspace are dropped.
  - [x] M5: a front opened with a turn records one event.
  - [x] M6: at most 400 titled items per list are decided and screened; the others are counted.
  - [x] Lot gate:
    - [x] `make test-cluster-mesh SCOPE=tests/memory ENV=test-memory-host-recall`
    - [x] Typecheck, lint, `closing.spec.ts` and `h2a-host-adapter.spec.ts`

- [x] **Lot 6 — Delta review corrections (review of `f8e27d7b1`)**
  - [x] N1: a block reports only what its own worktree and role lack; events whose owner is unknown are a separate count.
  - [x] N2, N3: an unreadable event is skipped and counted once; a journal where every read fails is still unknown.
  - [x] N4: Track's process group ends after a success too.
  - [x] N5: a front first used by a duplicate refuses another event.
  - [x] N6: the masked count says which texts it covers; a turn without text is counted, never quoted.
  - [x] The caller's `AbortSignal` stops the reading of turns.
  - [x] Lot gate:
    - [x] `make test-cluster-mesh SCOPE=tests/memory ENV=test-memory-host-recall` (includes `tests/memory-host`)

- [ ] **Lot N — Final validation**
  - [x] Typecheck and lint green on the final head.
  - [x] `make down-volumes`: N-A, no compose service or volume was created
  - [x] Push the branch. No PR: lot A5 integrates it.
