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
  - `packages/chat-ui/package.json` (BR1096-EX1 only)
  - `package-lock.json` (BR1096-EX1 only, `packages/chat-ui` version entry)
  - `packages/chat-ui/tests/chat-conversation.spec.ts` (BR1096-EX1 only, version-pin sync)
  - `packages/chat-ui/tests/documents-module.spec.ts` (BR1096-EX1 only, version-pin sync)
  - `.github/workflows/ci.yml` (BR1096-EX3 only, installed-pair `UI_ARCHIVE` line)
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- **BR1096-EX1** (declared before use): land the `chat-ui` minor bump (`1.0.1` -> `1.1.0`) for the pane state model, per the design lot table (lot 4: "Bump the package minor") to satisfy `enforce-package-bump` (PR #1096 finding 1). Reason: lots 1-3 add `src/pane/*` without a version bump. Impact: two version lines plus syncing the two version-pinned assertions (`chat-conversation.spec.ts`, `documents-module.spec.ts`); no API change. Rollback: revert the four version lines.
- **BR1096-EX2** (retrospective record): lot 1 recount under the DESIGN:117 rule (additions plus deletions, tests and plan checkbox included) is +149/-4 = 153 changed lines, above the 150 ceiling and the 125 planned maximum; the reported 145 excluded the checkbox edit. Reason: fixture plus vector tests plus checkbox in one lot. Impact: accounting only; no extra behavior. Rollback: none (record only; future lots keep the split rule).
- **Fixes — PR #1096 REQUEST CHANGES (Wonder review)**
- [x] **Fix 1** — chat-ui minor bump under BR1096-EX1
- **BR1096-EX3** (declared before use): align the installed-pair `UI_ARCHIVE` argument (`sentropic-chat-ui-1.0.1.tgz` -> `1.1.0.tgz`) with the allocated candidate (precedent `e5932ef66d`); all qualification checks, triggers, guards and budgets unchanged. Reason: `validate-chat-ui` hardcodes the previous archive name and refuses the missing file. Impact: one workflow argument line. Rollback: align the exact filename with the next package allocation.
- [x] **Fix 1b** — installed-pair archive alignment under BR1096-EX3
- [x] **Fix 2** — workspace/portfolio matching through the shared attribution set (`also`); graphlm tests both tabs; also-only portfolio
- [x] **Fix 3** — conflicted answers retryable (conflict -> refresh -> resubmit -> committed)
- [x] **Fix 6** — unmatched receipts change no focus; revision folds principal/node/visibility; receipt-after-reselection test
- [x] **Fix 5** — branch-collapse focus restore keeps focus on the branch itself
- [ ] **Fix 7** — remove the root branch file in the final merge-prep commit (no merge in this task)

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
