# Feature: chat-ui pane state model (lots 1-3)

## Objective
Build the chat-ui pane state model: frozen r4 identity/scope fixture, scope/tab/fold state, stale reads and answer receipts.

## Scope / Guardrails
- Scope limited to pane state model and its tests.
- Make-only workflow, no direct Docker commands.
- Branch work in `tmp/chatui-pane-state` worktree.
- Test campaigns on `ENV=test-chatui-pane-state`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` is passed last.
- Ports: `API_PORT=9791 UI_PORT=5991 MAILDEV_UI_PORT=1891`.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `spec/fixtures/chat-pane/r4.json`
  - `packages/chat-ui/src/pane/types.ts`
  - `packages/chat-ui/src/pane/state.ts`
  - `packages/chat-ui/src/pane/requests.ts`
  - `packages/chat-ui/tests/pane-r4.test.ts`
  - `packages/chat-ui/tests/pane-state.test.ts`
  - `packages/chat-ui/tests/pane-requests.test.ts`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - None used in lots 1-3.
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
No exceptions declared. No blockers.

## AI Flaky tests
Accept only non-systematic provider/network nondeterminism as `flaky accepted`. Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (lots 1-3 are sequential pure-model work, one test cycle)
- [ ] **Multi-branch** (not needed, no independent CI streams)
- Rationale: Sequential lots on one branch, single final test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT on the integrated branch after UI changes exist. Lots 1-3 are model-only, no UAT.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm worktree `tmp/chatui-pane-state` on branch `feat/chatui-pane-state`
  - [x] Confirm scope and guardrails
- [x] **Lot 1 — Frozen r4 identity/scope vector** (145 lines, gate green 539 tests)
  - [x] RED: `packages/chat-ui/tests/pane-r4.test.ts` fails on missing `src/pane/types.ts`
  - [x] Add `spec/fixtures/chat-pane/r4.json`, `packages/chat-ui/src/pane/types.ts`
  - [x] Lot gate: `make test-chat-ui ENV=test-chatui-pane-state`
- [x] **Lot 2 — Scope/tab/fold state independent of session and placement** (88 lines, gate green 544 tests)
  - [x] RED: `packages/chat-ui/tests/pane-state.test.ts` fails on missing `src/pane/state.ts`
  - [x] Add `packages/chat-ui/src/pane/state.ts`
  - [x] Lot gate: `make test-chat-ui ENV=test-chatui-pane-state`
- [x] **Lot 3 — Stale reads and answer receipts** (101 lines, gate green 549 tests)
  - [x] RED: `packages/chat-ui/tests/pane-requests.test.ts` fails on missing `src/pane/requests.ts`
  - [x] Add `packages/chat-ui/src/pane/requests.ts`, extend `src/pane/state.ts`
  - [x] Lot gate: `make test-chat-ui ENV=test-chatui-pane-state`
