# Feature: Remote — durable sign-out and kept prepared messages

## Objective
- [ ] Join the durable sign-out of Remote, recorded in PostgreSQL for Remote alone and for the shared instance, with the prepared messages kept on the installed device and their erase-first sign-out.

## Scope / Guardrails
- [x] Scope limited to the joined work of `feat/remote-signout` and `feat/remote-kept-message`.
- [x] No service worker, no kept list, no kept conversation, no published package changed, no version raised, no timeout raised.
- [x] Work in isolated worktree `tmp/claude-questions` on branch `feat/remote-trial-next`, local only.
- [x] No push, no CI, no container and no local suite in this join.
- [x] Atomic commits under 150 lines via `make -s commit MSG="..."` after separate `git add`.
- [x] All code, comments, commits and PR text in English; user-facing copy in French and English per design section 6.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/remote/**`
  - [x] `packages/site-header/src/kept.ts`
  - [x] `apps/instance/**`
  - [x] `scripts/instance/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/pages/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`
  - [x] `package-lock.json` (Remote member range only, see BR-SIGNOUT-EX1)
- [x] **Exception process**:
  - [x] Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- [x] BR-SIGNOUT-EX1 — `package-lock.json` records the `~0.19.8` range of `packages/remote/package.json`. Impact: one line, no resolved version change. Rollback: revert the merge.

## AI Flaky tests
- [x] Not applicable (no AI tests in scope).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (one merge, then small commits)
- [ ] **Multi-branch**
- [x] Rationale: both features meet in the sign-out path of `packages/remote/src/ui/shell/app.ts`.

## UAT Management (in orchestration context)
- [ ] UAT runs on preproduction phone (iPhone and Android installed app) after CI passes.
- [ ] Owner trial in preproduction: sign out, restart, and check that the former cookie leads to the sign-in page.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `CLAUDE.md`, `rules/MASTER.md`, `DECISIONS.md`, and `DESIGN.md` sections 1, 2, 4, 5, 6, 8.
  - [x] Confirm worktree `tmp/pages-split` on `feat/remote-kept-message` via `harness check branch`.
  - [x] Validate scope boundaries and author `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.

- [x] **Lot 1 — Shared kept store extensions**
  - [x] Allow window injection in `isStandaloneApp`, per-site pending sign-out keys, and transactional write/delete predicates in `packages/site-header/src/kept.ts`.

- [x] **Lot 2 — Remote messages and kept draft book**
  - [x] Add bilingual copy in `packages/remote/src/ui/i18n/messages.ts`.
  - [x] Implement SHA-256 person/session/message digests, debounced and hidden-flush persistence, two-window non-overwrite guard, and thread arrival matching in `packages/remote/src/ui/chat/drafts.ts`.

- [x] **Lot 3 — Chat commands, model, session, and composer UI**
  - [x] Parse `createdAt` on user messages in `packages/remote/src/ui/chat/model.ts`.
  - [x] Mark records left transaction-complete before requests on every sending path, fall back online if the write fails, and settle records on sent or refused answers in `packages/remote/src/ui/chat/commands.ts`.
  - [x] Remove restored left texts already shown in the live thread after their send moment in `packages/remote/src/ui/chat/session.ts`.
  - [x] Surface restored draft and may-have-arrived notices in `packages/remote/src/ui/chat/controls.ts` and `packages/remote/src/ui/chat/Conversation.svelte`.

- [x] **Lot 4 — Catalogue and shell sign-out integration**
  - [x] Reconcile live catalogue rows by session digest and return unmatched kept texts to copy in `packages/remote/src/ui/catalogue/index.ts`.
  - [x] Wire kept store lifecycle, sign-out confirmation for waiting texts, erase-first sign-out, 401 sign-out redirect, and offline pending sign-out completion in `packages/remote/src/ui/shell/header.ts` and `packages/remote/src/ui/shell/app.ts`.

- [x] **Lot 5 — Unit tests, browser gate, and equivalence manifest**
  - [x] Add unit tests covering increment 2 and every requirement in `packages/remote/tests/kept-messages.test.ts`, `chat-drafts.test.ts`, `live-shell-ui.test.ts`, `header-ui.test.ts`, and `ui-language.test.ts`.
  - [x] Add `packages/remote/tests/browser-gate/kept.browser.ts`, register it in `login.browser.ts`, and update `packages/remote/equivalence.json`.

- [x] **Lot 6 — Increment 2 review**
  - [x] Integrate the corrected Pages base.
  - [x] Bound kept message writes and check restored messages against their thread.
  - [x] Add regression coverage for draft return and sign-out with unavailable storage.
  - [x] Address the Pages static, Remote browser, and Remote package test failures from CI run 53135042678.
  - [x] Plumb abort signals into kept erase and owner sync, require a published list for give-back, settle committed writes and mounted erase retries, clear dismissed drafts, and avoid caching failed digests.
  - [x] Add regression tests for aborted erase and owner sync and for writes committed before abort.
  - [x] Add regression tests for pre-list give-back and dismissed or copied draft non-resurrection.
  - [x] Push `feat/remote-kept-message` and dispatch CI.

- [x] **Lot 7 — Durable sign-out**
  - [x] Record each sign-out in `remote.site_session_revocations` and open the store in the composition shared by Remote alone and the instance.
  - [x] Keep the typed 503 answers of the chat and phone routes during an outage.
  - [x] Render `session-revocations.sql` in the migration of the instance and check its file list.
  - [x] Cover a database without the table: start, closed data and recovery without restart.

- [x] **Lot 8 — Join of both branches**
  - [x] Merge `feat/remote-signout` into `feat/remote-trial-next`.
  - [x] Keep the page for a retry when the connection of a failed sign-out is refused, with its test.
  - [x] Send a pending sign-out once more on a refused session and settle its mark on that answer, with its test.
  - [x] Review the other 401 answers, the expected test counts and `equivalence.json`.

- [x] **Lot 9 — Remote tests of CI run 53137186378**
  - [x] Let the first press of the sign-out settle before the second one in its unit test.
  - [x] Await each count of the kept texts in the browser gate, on the clock of the test process.
  - [x] Name the button that erases a returned text after what it does, in both languages.
  - [x] Finish a pending sign-out from an open page that the site refuses, as at the start, with its test.

- [x] **Lot 10 — Sign-out and kept-text review**
  - [x] Give a running sign-out ownership of the outcome after copy clearing, with a regression test.
  - [x] Restore the retry action after ten seconds without a session or sign-out answer, with a fake-clock test.
  - [x] Move focus to the open page replacement card and wait for one settlement at a time, with a regression test.
  - [x] Keep the confirmed emergency stop on the accepted-session sign-out card without opening sessions, with a regression test.
  - [x] Show different French and English copy for an answered failure and a sign-out without an answer.
  - [x] Offer kept texts from closed sessions for copying once the catalogue has settled.
  - [x] Await the copied feedback and verify clipboard contents in the phone-share and pane browser gates.
  - [x] Defer same-connection refusal classification beyond the review's ten-line allowance.

- [ ] **Lot 11 — Final validation**
  - [ ] CI green: `validate-remote`, database shards (105 and 47), manifests, `test-instance`, instance image.
  - [ ] Owner trial, then remove `BRANCH.md` and merge.
