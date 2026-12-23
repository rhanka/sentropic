# Feature: One language and clear answers in Remote (`fix/remote-language`)

## Objective
- [x] Every text of Remote comes from one catalogue in French and English, the page speaks the language of the browser or the one chosen by hand, and the labels are short.
- [x] A stop works again after a recovery, asks before it revokes, and never says that it failed when it may have worked; a refused or lost recovery says so at once; the page without a workstation gives the next step; no workstation is approved by a key pressed too early.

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
  - `BRRL-EX2`, allowed by the conductor on 23 December 2026: two lines of `packages/remote/Makefile` make `test-remote-browser` run the existing target `test-remote-login` first. Reason: no other gate cuts a real sign-in window from its page, and a step of its own in `ci.yml` selects every job of the repository. Impact: the browser step of `validate-remote` is longer, and so will be the joint browser gate once its pin has this change. Rollback: revert the commit.

## Feedback Loop
- [x] `BRRL-FL1` — `clarification`: the design of the header (`FINAL.md`, lots A8, B4 and B5) keeps these texts and replaces the look; sign-out inside the identity button belongs to lot A8.
- [x] `BRRL-FL2` — `clarification`: the stop button stayed disabled after a stop and a recovery until the page was reloaded. It is now disabled only while its request runs, and the facts of a stop leave with its lock.
- [x] `BRRL-FL3` — `clarification`: the answer to a stop has no fact about the key, so the page says that its revocation was requested.
- [ ] `BRRL-FL4` — `attention`: the browser of the owner showed English. The old page read only the first language of the browser; that his browser puts another language first is likely, not verified. If English comes before French there, the page starts in English until French is chosen once.
- [x] `BRRL-FL5` — `clarification`: on `a25823f18` plus the words of the session states, 701 tests passed, none failed, 97 skipped for lack of a database; the browser target passed 12 of 12 in 42 seconds on the workstation.
- [ ] `BRRL-FL11` — `attention`: the repairs of Lot 2 were written test first, each test in the commit before its code. The workstation has less than the 50,000 MiB of free disk that its rule asks for, so the failure of these tests on the old code was read, not run; the CI is the first run of every commit since `e97f6777dc`.
- [x] `BRRL-FL12` — `clarification`, decided by the conductor on 23 December 2026: on the qualification profile, a test profile, the commands to copy keep their setting names. Production never sends the enrolment reference, so its page shows only `h2a remote status`.
- [x] `BRRL-FL13` — `clarification`, review of the repairs at `d6ba81886a`: « Check again » always asks again, the last read wins; the notice names the action being confirmed and says when its window never answered; no recovery starts while a stop is sent, and choosing a recovery closes a stop review; the scan of texts follows a name to its declaration. The point on the joint gate belongs to the branch `fix/joint-gate-review`.
- [x] `BRRL-FL14` — `clarification`, last review at `df000be4de`: a stop without an answer after 10 seconds, the limit that the chat already uses, says that its state is unknown and can be sent again; a second stop is safe, because the server only sets the same locks and revokes the same keys again. The end of a recovery keeps the name of its action. A stop review closed by a recovery or a lost connection says that the stop was not sent.
- [ ] `BRRL-FL15` — `attention`, carried from the last review: the scan of texts does not follow a name assigned later, a function parameter or a property; « Check again » does not cancel the reads that it replaces, whose answers are ignored. The fetch by commit of the joint gate is proven only by its own CI job, outside this branch.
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
- The owner opens Remote in preprod in French, stops everything, resumes, then stops again; then reads the page without a workstation.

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

- [ ] **Lot 2 — Four repairs (B3a to B3d of the approved design)**
  - [x] Stop: the recovery card asks before it revokes; the header changes its text and its button when the box is ticked; an unclear answer is "unconfirmed"; an ended session is said; nothing is kept for later.
  - [x] Recovery: a refusal without a ticket is shown at once and the empty window closes; the help of a blocked window stays, and Continue shows only with a ticket; a lost answer offers to reconnect; the remaining lock is named.
  - [x] No workstation: the page of production says what to do; a failed read removes older commands.
  - [x] Approval: after the code, the focus goes to the fingerprint; Enter approves nothing.
  - [ ] Lot gate:
    - [ ] `make -f packages/remote/Makefile typecheck-remote lint-remote test-remote ENV=test-remote-header`
    - [ ] `make -f packages/remote/Makefile test-remote-login ENV=test-remote-header`
    - [ ] CI of the pull request
