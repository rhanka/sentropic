# Feature: Prove typing in Remote with the published h2a client (`feat/remote-typing-proof`)

## Objective
- [x] Prove, with the published h2a workstation client and the candidate image, that a signed-in page takes control of a shared terminal after the passkey step, types a line and sees the answer, and that nothing is typed without control.

## Scope / Guardrails
- [x] Branch created from `fb7e72744` (`origin/main`); isolated clone `tmp/clones/remote-typing-proof`.
- [x] Make-only; `ENV=test-remote-typing-proof` last. The Remote gates publish no host port. Heavy gates run one at a time through the shared lock.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge.
- [x] The rules on the length of control (#1316) and on when a passkey is asked do not change.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `packages/remote/tests/interop-gate/**`, `BRANCH.md`
- **Forbidden Paths**: root `Makefile`, `docker-compose*`, `.github/**`, `packages/cluster-mesh/**`, `packages/auth-hono/**`, `packages/remote/deploy/**`.
- **Conditional Paths** (`BRRTP-EXn` required, only if the proof reveals a defect): `packages/remote/src/**` and its unit tests.
- **Exception process**:
  - [x] `BRRTP-EX1` (approved by the conductor): `packages/remote/tests/interop-verdict.test.ts`, lines 7, 9 and 16, and the comment on line 347 of `packages/remote/Makefile`, where the number of cases goes from 20 to 21.
    - Rationale: the unit test pins the number of cases, so a new case turns it red.
    - Impact: the number only; no assertion is loosened, and no recipe of the Makefile changes.
    - Rollback: revert the commit that adds the case.

## Feedback Loop
- [x] `BRRTP-FL1` `clarification`: the conductor approved `BRRTP-EX1` on 22/12.
- [ ] `BRRTP-FL2` `attention`: on a workstation without a working `chronyc`, h2a refuses control with `authority-absent`, and the page only shows `not-available` after a confirmed passkey. This is a rule of h2a, not changed here.
- [ ] `BRRTP-FL3` `attention`: not covered here: a native PTY host (the terminal is a double below the bridge), Chromium with the published client, h2a later than rc.6.

## AI Flaky tests
- [x] None: no AI call in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch**: one case and its fixtures.

## UAT Management (in orchestration context)
- [x] No product surface changes. The owner's acceptance on the deployed site is not part of this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the control and step-up code of the broker, the page and the h2a client pinned by the gate.
  - [x] Build the candidate image of this commit: `make -f packages/remote/Makefile build-remote-image ENV=test-remote-typing-proof`

- [x] **Lot 1 — The case `shared-control-input`**
  - [x] Updated `tests/interop-gate/h2a-workstation.ts`: a terminal below the real h2a bridge that keeps each write and answers each line.
  - [x] Same file: every case with a terminal uses it, for output and for control; the case states the clock error h2a reads from chrony on a workstation.
  - [x] Updated `tests/interop-gate/site.ts`: the passkey step through the test issuer of the gate, from the ticket of the page.
  - [x] Updated `tests/interop-gate/browser.ts`: send one record and wait for its answer.
  - [x] Updated `tests/interop-gate/cases.ts`: refused without the passkey step, exact bytes and reply with control, refused after the release.
  - [x] Lot gate:
    - [x] `make -f packages/remote/Makefile test-remote SCOPE="tests/interop-verdict.test.ts" ENV=test-remote-typing-proof`
    - [x] Red, one run of `make -f packages/remote/Makefile test-remote-interop ENV=test-remote-typing-proof` with three altered copies: other bytes expected, passkey step left out, release left out; 3 failed of 3.
    - [x] Green: the same command on the committed files, h2a 0.98.13-rc.6, 21 cases passed of 21.
  - [x] API, UI and E2E suites of the main product: not concerned, no file of theirs changes.

- [ ] **Lot 2 — Final validation**
  - [x] `make -f packages/remote/Makefile typecheck-remote lint-remote test-remote ENV=test-remote-typing-proof`: 664 passed, 0 failed, 97 skipped.
  - [ ] Draft pull request with this file as its text.
  - [ ] CI green.
