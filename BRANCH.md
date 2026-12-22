# Fix: Deliver the terminal event of a session turn to every reader (`fix/api-session-terminal-event`)

## Objective
A session turn can end without its terminal event reaching the reader of the stream. Find the cause, prove it with a deterministic test, and correct it in the program.

## Scope / Guardrails
- [x] Branch created from `fb6b4016f` (main); isolated clone `tmp/clones/api-terminal-event`.
- [x] Make-only; API_PORT=8856 UI_PORT=5256 MAILDEV_UI_PORT=1156 `ENV=test-api-terminal-event` last; heavy runs go through the shared workstation lock.
- [x] Commits of at most 150 changed lines; no force-push; the merge waits for the owner's approval.
- [x] No change to the event contract, the database schema or cluster-mesh.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `api/src/services/chat/**`
  - `api/tests/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - every other path
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none
- **Exception process**:
  - Declare exception ID `BRTE-EXn` in `## Feedback Loop` before touching any other path.

## Feedback Loop
- [x] none

## AI Flaky tests
- [x] Not applicable: no AI test is in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one file of the program, one new test file.

## UAT Management (in orchestration context)
- [x] No UAT: no user interface changes in this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the turn host, the mesh reader and the session-turn tests.
  - [x] Confirm ports, environment and allowed paths.
- [x] **Lot 1 — Terminal event delivery**
  - [x] New `api/tests/api/session-turn-stream-end.test.ts`, red on the baseline (3 of 3 cases): the turn ends between the last empty read and the end check.
  - [x] Correct `stream()` in `api/src/services/chat/session-turn-host.ts`.
  - [x] Lot gate:
    - [x] `make typecheck-api` and `make lint-api`
    - [x] Existing API tests, unchanged: `api/tests/api/session-turn-{model,claim,transport,sessions-list}.test.ts` (17 tests), `api/tests/unit/session-turn-*.test.ts` (87 tests)
    - [x] `make test-api-endpoints SCOPE="tests/api/session-turn-stream-end.test.ts" ... ENV=test-api-terminal-event` (3 tests)
    - [x] `session-turn-model.test.ts` and `session-turn-stream-end.test.ts` repeated 25 times: 25 green
    - [x] UI and E2E tests: none, no surface of these suites changes
- [ ] **Lot 2 — Final validation**
  - [ ] Draft pull request created from this file.
  - [ ] CI followed to the end; cause of every red job recorded.
  - [ ] Owner's approval, then removal of this file and merge.
