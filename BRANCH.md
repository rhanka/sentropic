# Feature: Workstation memory, lot A1 — host module, identity and enrolment

## Objective
Give `@sentropic/cluster-mesh` the part of the single local service that records the sessions of the enrolled CLIs, with an identity per CLI, an owner enrolment typed at a terminal, and a journal that survives a restart.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/src/memory-host/**` and its tests.
- Plan of record: memory path, section 10, lot A1, as amended by the owner answers of 2026-12-21 (one local service only, open list of CLIs, retention and access of one year).
- No migration, no API, UI or E2E change. No compose service is started, so no port is reserved.
- Make-only workflow, no direct Docker commands, no Python.
- Work happens in the clone `tmp/clones/memory-host-core`; the root workspace is reserved for the user (`ENV=dev`).
- Tests use temporary homes only: no enrolment, unit, hook or CLI configuration on the real workstation.
- In every `make` command, `ENV=test-memory-host-core` is the last argument.
- Commits stay under 150 changed lines, except the replacement of this file (`BRMEM-EX1`).
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/src/memory-host/**`
  - `packages/cluster-mesh/src/memory/**`
  - `packages/cluster-mesh/tests/memory-host/**`
  - `packages/cluster-mesh/tests/memory/**`
  - `packages/cluster-mesh/assets/memory-host/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/workflows/**`
  - `package.json`, `package-lock.json` and every other manifest or lockfile (lot A5)
  - `packages/cluster-mesh/src/workstation/local/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none
- **Exception process**:
  - Declare exception ID `BRMEM-EXn` in `## Feedback Loop` before touching any conditional or forbidden path.

## Feedback Loop
- `acknowledge` BRMEM-EX1: this file replaces the plan of an earlier merged branch, so its commit is over 150 changed lines. Impact: none on the package. Rollback: revert the commit.
- `closed` BRMEM-Q1: the single service is `sentropic-mesh`, built by lane S1 (`feat/mesh-local-service`); this lot writes no daemon, socket, unit, service lock or binary.
- `clarification` BRMEM-Q2: `MemoryCli` is open to later CLIs, same `schemaVersion` (approved by the conductor, 2026-12-21).
- `attention` BRMEM-Q3: real enrolment is an owner act and needs `--share-text` for text between CLIs; without it a CLI receives references only.
- `attention` BRMEM-Q4: the entry id format (`journalEntryId`) and the recall come from lot A2 and are injected; lot A5 wires them.
- `attention` BRMEM-Q5: no version bump here; lot A5 owns the manifests.
- `attention` BRMEM-Q6: residual risk, to be shown to the owner, not accepted by him yet: every guard is at the level of his account. A program running under it can read the recorded sessions and the tokens, and an agent that controls a terminal can type the displayed code. The enrolment screen says so; closing it needs another account for the service.
- `attention` BRMEM-Q7: a hook may retry a message only before any newer event of the session, and never stores it for later: an older message sent again is recorded again.
- `closed` BRMEM-Q10: a stop waits for the opening journal, 10 to 36 s for one year of events. Decided: `TimeoutStopSec=60`, and lane S1 waits at most 45 s for an opening that holds accepted messages.
- `attention` BRMEM-Q8: a crash between the sealed turn and the journal commit blocks the session (review finding I5). Lot A2 writes both in one transaction; until it is merged with this lot, no real enrolment.
- `closed` BRMEM-Q9: review finding I4 is answered by A2: `createMemoryService` awaits the index, so there is no `onJournalOpen` option.

## AI Flaky tests
- N-A: no AI test is in scope.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: lots A1, A2 and A3 build in parallel on one frozen message format; lot A5 integrates them in one PR.

## UAT Management (in orchestration context)
- No UAT on this sub-branch: nothing is installed or started. The owner acceptance runs after lot A5.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the plan and the code it cites; confirm clone, branch and scope.
  - [x] Confirm the environment: `ENV=test-memory-host-core`, no port, one container suite at a time.
- [x] **Lot 1 — Message format**
  - [x] `src/memory-host/wire.ts` as given by the plan, pushed first; then the open CLI type.
- [x] **Lot 2 — Private state, identity and enrolment**
  - [x] `paths.ts`, `registry.ts`, `credentials.ts`, `content-authorization.ts`, `revoke.ts`, `enrol.ts`.
  - [x] New tests: `tests/memory-host/{paths,credentials,content-authorization,enrol}.spec.ts`, helper `tests/memory-host/fixture.ts`.
- [x] **Lot 3 — Journal and host module**
  - [x] `envelope.ts`, `host-contract.ts`, `journal.ts`, `replies.ts`, `host.ts`.
  - [x] New tests: `tests/memory-host/{envelope,host}.spec.ts`.
- [x] **Lot 4 — Commands**
  - [x] `doctor.ts`, `cli.ts`: `enrol`, `status`, `doctor`, `disable`, `revoke`, for lane S1 to mount under `cluster-mesh memory`.
  - [x] New test: `tests/memory-host/cli.spec.ts`.
- [x] **Lot 5 — Corrections of the cross-family review**
  - [x] Complete enrolment screen, trust boundary, duration bounds, unique names, longer workspace id.
  - [x] Recall outside the queue with a time limit; messages already received are written at a stop; screening of the stored text.
  - [x] Updated tests: `tests/memory-host/{enrol,host,cli}.spec.ts`.
  - [x] `status` and `doctor` say that the memory is opening.
- [x] **Lot 6 — Corrections of the second review**
  - [x] N1: a stop waits for every message received, also while the journal opens.
  - [x] N2: the enrolment is read again just before the recall.
  - [x] N3: token files are synced again; the tests write fewer files instead.
  - [x] R1: the enrolment and the sharing right are read once more before the block is sent.
  - [x] N4: `status` and `doctor` name the states `starting`, `restarting` and `degraded` of the service.
- [x] **Lot N — Final validation**
  - [x] `make test-cluster-mesh SCOPE=tests/memory-host ENV=test-memory-host-core`
  - [x] `make test-cluster-mesh SCOPE=tests/runtime/h2a-mandate-verifier.spec.ts ENV=test-memory-host-core`
  - [x] `make test-cluster-mesh SCOPE=tests/memory/r12-access-and-degraded.spec.ts ENV=test-memory-host-core`
  - [x] `make test-cluster-mesh SCOPE=tests/session-binding.spec.ts ENV=test-memory-host-core`
  - [x] `make typecheck-cluster-mesh ENV=test-memory-host-core`
  - [x] `make lint-cluster-mesh ENV=test-memory-host-core`
  - [x] API, UI and E2E tests: N-A, no file under `api/`, `ui/` or `e2e/` changes.
  - [x] UAT: N-A on this branch.
  - [x] `make down-volumes ENV=test-memory-host-core`
  - [x] Push the branch. No PR: lot A5 integrates.
