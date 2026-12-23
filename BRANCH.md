# Feature: Never lose a passkey confirmation of Remote (`fix/remote-stepup-wait`)

## Objective
- [x] After the passkey, the open page unlocks or gives control by itself, and says at every moment what it waits for, that it succeeded, or why it did not.

## Scope / Guardrails
- [x] Branch created from `a93c1d44e6` (main after #1329); isolated worktree `tmp/remote-header`.
- [x] Make-only; `ENV=test-remote-header` last. One container at a time; 45 GB of free disk read before each one.
- [x] Not changed: the server, the routes, the CSP, the order and the conditions of the security steps. A challenge stays tied to its connection and is used once.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/**`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/**` and `apps/**`.
- **Conditional Paths**: `packages/remote/src/server/**`, for this defect only and with a test. Not used.
- **Exception process**: `BRRSW-EXn`, reported to the conductor with rationale, impact and rollback before use.
  - `BRRSW-EX1`, allowed by the conductor on 23 December 2026: `packages/remote/equivalence.json` records the two changed pinned files (`session-controls/view.ts`, `terminal/view.ts`) and the four new files. Reason: `relocation-equivalence.test.ts` refuses a change that is not recorded on purpose. Impact: none on the program; the test and the source commit are unchanged. Rollback: revert the commit.

## Feedback Loop
- [x] `BRRSW-FL1` — `clarification`, cause: the sign-in service answers with `Cross-Origin-Opener-Policy: same-origin` (`apps/auth-idp/idp-app.ts:156`), which cuts its window from the page. The page then read the window as closed, ended the wait after 250 ms and never asked for the proof again. Reproduced in Chromium for the four actions; for the three unlocks, one answer 202, then nothing.
- [x] `BRRSW-FL2` — `clarification`: the sign-in service of the browser gate did not send this header, so no gate could see the defect. It does now.
- [ ] `BRRSW-FL3` — `attention`: one typecheck container started with 44,915 MiB free, under the floor of 45 GB. The floor is now checked by the command that starts the container.

- [x] `BRRSW-FL7` — `clarification`: review MAJOR-1 and MINOR-1 fixed; an unlock answer replaces the locks on screen only when both generations are known and its own is newer; MINOR-2, 3 and 4 go to the language branch.
- [x] `BRRSW-FL6` — `clarification`: the full suite and the CI of `7698a9e89` failed on tests 550 and 551 only, for the record of `BRRSW-EX1`; 689 passed, 97 skipped.
- [x] `BRRSW-FL4` — `clarification`: the six tests of `unlock.browser.ts` fail on the page code of main and pass on this branch. Their screenshots go to `tmp/remote-login-shots`. `test-remote-login` is not a job of the CI: there, `test-remote-browser` covers taking control with the same header.
- [ ] `BRRSW-FL5` — `attention`: the lock card itself stays in French only, and its long labels are unchanged. They belong to the branch of the languages.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one test cycle. The languages and the labels follow in their own branch.

## UAT Management (in orchestration context)
- The owner unlocks and takes control in preprod after the merge.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the ceremony, the recovery poll, the retries of a terminal and the headers of the sign-in service.
  - [x] Reproduce in a real browser before any correction.

- [ ] **Lot 1 — Correct**
  - [x] A window that reads as closed after the handoff no longer ends the wait.
  - [x] Each step is visible in the language of the browser, with a way to start again.
  - [x] A connection renewed during the wait is reported.
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote lint-remote ENV=test-remote-header`
    - [ ] `make -f packages/remote/Makefile test-remote ENV=test-remote-header`
    - [x] `make -f packages/remote/Makefile test-remote-login ENV=test-remote-header`
    - [ ] CI of the pull request
