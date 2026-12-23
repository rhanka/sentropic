# Feature: One language at a time in Remote (`fix/remote-language`)

## Objective
- [x] Every text of Remote comes from one catalogue in French and English, the page speaks the language of the browser or the one chosen by hand, and the labels are short.

## Scope / Guardrails
- [x] Stacked on `fix/remote-stepup-wait` (#1337) at `8563a45f8`; isolated worktree `tmp/remote-language`.
- [x] Make-only; `ENV=test-remote-header` last. One container at a time; 50 GB of free disk read before each one.
- [x] Not changed: the server, the routes, the CSP, the database, the order and the conditions of the security steps, the order of the header.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/**`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/**` and `apps/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRRL-EXn`, reported to the conductor with rationale, impact and rollback before use.
  - `BRRL-EX1`, allowed by the conductor on 23 December 2026: `packages/remote/equivalence.json` records the changed pinned files and the new files. Reason: `relocation-equivalence.test.ts` refuses a change that is not recorded on purpose. Impact: none on the program. Rollback: revert the commit.
  - `BRRL-EX2`, allowed by the conductor on 23 December 2026: one step in the `validate-remote` job of `.github/workflows/ci.yml` runs the existing target `test-remote-login`. Reason: no other gate cuts a real sign-in window from its page. Impact: a longer job, added duration to be read in the CI. Rollback: remove the step.

## Feedback Loop
- [x] `BRRL-FL1` — `clarification`: the design of the header (`FINAL.md`, lots A8, B4 and B5) keeps these texts and replaces the look; sign-out inside the identity button belongs to lot A8.
- [x] `BRRL-FL2` — `clarification`: the stop button stayed disabled after a stop and a recovery until the page was reloaded. It is now disabled only while its request runs, and the facts of a stop leave with its lock.
- [x] `BRRL-FL3` — `clarification`: the answer to a stop has no fact about the key, so the page says that its revocation was requested.
- [ ] `BRRL-FL4` — `attention`: the browser of the owner showed English. The old page read only the first language of the browser; that his browser puts another language first is likely, not verified. If English comes before French there, the page starts in English until French is chosen once.
- [x] `BRRL-FL5` — `clarification`: on `a25823f18` plus the words of the session states, 701 tests passed, none failed, 97 skipped for lack of a database; the browser target passed 12 of 12 in 42 seconds on the workstation.
- [ ] `BRRL-FL6` — `attention`: on a locked page, the notice and the card both say that only passkey confirmations are allowed. The locked page of lot B4 replaces both.
- [x] `BRRL-FL7` — `clarification`, review MAJOR-1: the header, "Stay stopped" and "Revoke the key" share one request at a time, until its answer is on screen. The facts and the failure text of a stop leave with the lock. A stop that fails is always said, even when a lock was lifted meanwhile.
- [x] `BRRL-FL8` — `clarification`, review MINOR-1: the texts say again that the workstation is locked, that restricted mode concerns this connection, and that a recovery asks for the passkey. The quarantine text gives no recipe: a quarantine can happen without a revocation, and the steps then differ.
- [x] `BRRL-FL9` — `clarification`, review MINOR-2 to MINOR-6: six French sentences; the name of an unnamed session and of the conversation follow the language; so does the title of the passkey windows; incomplete site values have their own text; the language tests read joined lines, tooltips and sentences kept in a constant.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one catalogue, one test cycle.

## UAT Management (in orchestration context)
- The owner opens Remote in preprod in French, stops everything, resumes, then stops again.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read every screen of `packages/remote/src/ui` and list the texts written in one language only.

- [ ] **Lot 1 — One catalogue**
  - [x] Every text, label and accessible name in `src/ui/i18n/messages.ts`, with short wording and no internal word.
  - [x] The choice remembered on this browser, else its first language that the page speaks, else French, in the passkey windows too.
  - [x] Tests: both languages for every key, no text written elsewhere, no mixed screen, stop after a recovery.
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote lint-remote ENV=test-remote-header`
    - [x] `make -f packages/remote/Makefile test-remote ENV=test-remote-header`
    - [x] `make -f packages/remote/Makefile test-remote-login ENV=test-remote-header`
    - [x] Screenshots in both languages, 1440 and 412 px, read
    - [ ] CI of the pull request
