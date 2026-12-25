# Feature: Read a Claude session from Remote (`integ/cluster-mesh-0520`)

## Objective
- [ ] From Remote, a person reads the conversation of a shared Claude session running on their workstation, sees what it writes and what it waits for, and opens its terminal at the present; the workstation decides what may leave.

## Scope / Guardrails
- [x] Scope limited to `packages/cluster-mesh`, the structured chat specification (`BRCV-EX4`), the release versions (`BRCV-EX1`) and the Remote unlock test (`BRCV-EX3`).
- [x] No migration, no route, no new runtime dependency.
- [x] Make-only workflow; `ENV=test-cm-conversation` as the last argument; heavy gates run in the CI.
- [x] Join the lots in the isolated worktree `tmp/cm-join` with `ENV=test-cm-join`.
- [x] All new text in English; no attribution trailer; no force-push; no merge to main from this session.
- [ ] Commits of at most 150 changed lines: not met for 4 of 190 non-merge commits before this plan (largest 252), nor for the commit that replaces the inherited plan.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json` and `api/package-lock.json` for the cluster-mesh workspace version only (BRCV-EX1, BRCV-EX5)
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - `packages/remote/tests/browser-gate/unlock.browser.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `api/**`, `ui/**`, `apps/**` and `packages/remote/**`, except under `BRCV-EX1`, `BRCV-EX3` and `BRCV-EX6`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/remote/package.json`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRCV-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] `BRCV-EX5` — `attention` The root and API package locks mirror the cluster-mesh workspace version for `0.52.0` under `BRCV-EX1`. Only the linked version changes. Restore the previous version in both locks to roll back. The Remote candidate pin follows under `BRCV-EX6`.
- [x] `BRCV-EX6` — `attention`: `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the Remote package pins the version of cluster-mesh, and `packages/remote/Makefile` compares the two. Impact: that version string only, no dependency change. Rollback: revert the commit.
- [x] `BRCV-EX3` — `attention` (CM-CI-3) — `packages/remote/tests/browser-gate/unlock.browser.ts`. The socket can hide the banner before the recovery POST completes. Wait for the reply and its visible confirmation within the same deadline. Test only. Revert this patch to restore the banner-only wait.
- [x] `BRCV-EX4` — `attention` Update section 7.6 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` with A1 as requested in the answer contract. The change documents Claude's one-time choices and the link limit. Revert the section with the grammar to roll back.
- [x] `BRCV-EX1` — `attention`: `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the CI asks for a version bump of cluster-mesh and these files mirror that number. Impact: version strings only, no dependency change. Rollback: restore `0.48.3` in the three files.
- [x] `BRCV-EX2` — `attention` The comments leaf needs to admit the current cluster-mesh release. Raise its ceiling to `<0.53.0` in `packages/cluster-mesh/src/modules/catalog.ts` and test the new boundary in `packages/cluster-mesh/tests/modules/registry.spec.ts`. Restore the previous ceiling and test to roll back.
- [ ] `BRCV-FL1` — `attention` (review, minor): a `down` that joins a `killed` stop now keeps 1,500 ms for its private cleanup; `down` then `lifetime-exceeded` still loses the hard-expiry scan.
- [x] `BRCV-FL2` — `attention` (review, minor): corrected; an unreadable boot time disables parking for that pool of readers.
- [ ] `BRCV-FL3` — `attention` (review, minor): after a failed directory sync, a published withdrawal now signals the agent and reports `deny-unconfirmed`; a published grant is still reported as unavailable.
- [x] `BRCV-FL4` — `acknowledge`: `SEND_WAIT_NOTICES` is `true`; that the page removes resolved cards is not verified from this branch.
- [ ] `BRCV-FL5` — `attention`: still to be done: the official test suite, the trial of the whole with a real Claude session, and a real browser on the joined opening. The sentence lot passed its real-Claude check (5 of 5), and so did the mandatory live check on the follow-up lot (5 of 5), before the second terminal lot was joined.
- [x] `BRCV-FL6` — `attention`: corrected; a fresh watch republishes unchanged summaries, and after a refused list the first changed list that fits restarts the watch once.
- [ ] `BRCV-FL7` — `attention`: a second watch is counted as credit.
- [ ] `BRCV-FL8` — `attention`: mixed versions are unchanged; an older CLI or worker can leave private files without warning, and refuses the whole share list once a history agreement is recorded.
- [ ] `BRCV-FL9` — `attention` (review of the sentence lot, five minors): in two fault cases the notice can precede the sentence within one refresh; an unchanged file skips the replay binding, with no disclosure; a finished file without removal token stays until the reader removes it; with a misaligned transcript the end of a sentence is left out behind a gap.
- [ ] `BRCV-FL10` — `attention`: terminal opening limits: output is not masked, as before; a whole cursor of 2 or more needs a validated screen, otherwise the resume is refused and a fresh open is needed; a change of height alone can lose lines above until h2a refreshes its history; live resize needs the relay of stp-apps and the page; tmux sessions stay not operable.
- [x] `BRCV-FL11` — `acknowledge`: terminal reviews closed. Second review: 0 blocker, and its last major is corrected in this branch (a contiguous replacement screen is marked before its first byte). Review of the follow-up lot and of its join: PASS, 0 blocker, 0 major, 4 minors (`BRCV-FL12`). The last lot (CI and terminal corrections) has no independent review of its own.
- [ ] `BRCV-FL12` — `attention` (review, four minors): a refused catalogue that stays unchanged keeps conversations closed until a change or a reconnection; one unreadable boot time disables parking until the worker restarts; a dead sender whose process id is reused can block the confirmation of a stop; the comment above `SEND_WAIT_NOTICES` still states the former precondition.

## AI Flaky tests
- [x] N-A: no AI provider in the automated tests of this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Rationale: one package and one test cycle; side branches are joined into this one.

## UAT Management (in orchestration context)
- [ ] The owner opens on a phone a shared Claude session with a long history: terminal at the present, conversation, live text, older messages after the agreement, then stop sharing.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Started from `origin/main` at `fab25f9dcd`; `origin/main` at `7c1d3b4714`, `9b22468562` and `9b5c28451d`, merged in.
  - [x] Scope validated: before `BRCV-EX1`, every file of `origin/main...HEAD` is under `packages/cluster-mesh`.
- [x] From `origin/main` at `9b5c28451d`, the remote screen and no work of this branch: **Lot 5i — After the trials of the small lot** (one test seen failing first for each defect)
  - [x] The lines of the past that a person asks to see let nothing in, by any way, until the output of now is there: the page says so over them, and what closes the keys ends by itself.
  - [x] Whoever takes control or types in the terminal before a conversation is known stays there: the page says that the conversation is ready, and one tap shows it.
  - [x] Nor does a text of the terminal that waited for control leave once the terminal opened again, or the terminal answer its program by itself. A message of the conversation and a stop do not wait for the lines of the terminal, and a message never answers a question of Claude.
  - [x] Who comes back to the page while the window of the passkey is still open can start over at once, and a proof that comes after all is still taken.
  - [x] A stop that never left says so, and what kept it: no control, or a text that was still leaving.
  - [x] A plan or another request that the workstation cut says that its rest is in the terminal; no name of a tool stands above a plan in place of a reason.
  - [x] The end of a line written at once, by a dictation or a paste, is in sight once the program has written it, unless a finger moved the lines.
  - [x] No sign of the French words of a long opening goes alone to the next line.

- [ ] **Lot 1 — Conversation of a Claude session**
  - [x] Find the transcript of one running Claude process and read it within bounds.
  - [x] Turn records into events; stream them within consent and the credit granted by the site.
  - [x] Screen tool results and finished text; withhold image data and URIs.
  - [x] Publish consented session summaries from the catalogue watch.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh ENV=test-cm-conversation`
    - [ ] `make lint-cluster-mesh ENV=test-cm-conversation`
    - [ ] `make test-cluster-mesh ENV=test-cm-conversation`

- [ ] **Lot 2 — Live text**
  - [x] Ship the live text plugin with the package (`assets/claude-live-text`).
  - [x] Validate, screen and bound the text read from private files; reconcile it with the transcript.
  - [x] Resume after a cut; stop the plugin work when its step ends; sweep expired files.
  - [ ] Lot gate: as Lot 1, plus the validation of the plugin by a real Claude.

- [ ] **Lot 3 — Requests of Claude**
  - [x] Project the permission, question or plan that waits, screened and without delaying the question.
  - [x] Offer the notice only on an explicit request; remove its files on displacement and close.
  - [x] Turn `SEND_WAIT_NOTICES` on (`BRCV-FL4`).
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 4 — History on consent**
  - [x] Ask the agreement on the local terminal only; record it in the share store.
  - [x] Gate every read on it; page older messages by single-use cursor, resumed where interrupted.
  - [x] Verify older pages against one continuous read across split lines, reordered tool results, withheld image data and scan deadlines.
  - [x] Open verified conversations after a slow scan and retry older pages for up to three reads per request.
  - [x] Bound unverified first-page retries to 20 reads and keep following live lines as they grow past 8 MiB.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 5 — Stop and withdrawal**
  - [x] A withdrawal cancels pending sends before it is published and reports the unconfirmed ones.
  - [x] Stop, drain, kill and expiry retire authority and shares; one drain result for all causes.
  - [x] One share store for the local and the public entry points.
  - [x] Parked readers are closed on withdrawal, shutdown and unmeasurable pause.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 6 — Disk and link admission**
  - [x] Fence overdue links on the boot clock before draining stop and revocation orders.
  - [x] Admit the workstation without disk writes during synchronisation.
  - [x] Sync revocations to disk; keep a silent network from quarantining the workstation.
  - [x] Ask the site before authenticating; keep the former wait on sites without the question.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 7 — Terminal opened at the present**
  - [x] First opening sends the screen of now with the last lines above, then live output.
  - [x] Fall back to the kept output when the host has no screen to give.
  - [x] Terminal traffic no longer holds up the conversation.
  - [x] A withdrawal still stops everything, proved in two processes.
  - [ ] Lot gate: as Lot 1, plus a real browser on the joined opening.

- [ ] **Lot 8 — Sentences before the card**
  - [x] `feat/cluster-mesh-conversation` at `62867c2c13` joined into this branch.
  - [x] The retained sentence is published before the permission notice; each preview is reconciled once.
  - [x] Real-Claude check of this lot: 5 of 5.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 9 — After the trials of the session pane (0.52.0)**
  - [x] Tests: failed dials across a site installation keep ordinary retries; a lost reply still waits.
  - [x] Tests: the duplicate link wait survives a worker stop before the site replies.
  - [x] After a clean site close, a dial failing before the greeting follows ordinary delays; a lost reply waits 47 s.
  - [x] After Escape follow Claude’s session status, preserve armed loops and ignore stale task counts.
  - [x] Reset the old summary on session change and document context timing after `/resume`.
  - [x] Guard pane files by modification time when a process number is reused.
  - [x] Mark terminal returns filled only with the host screen and the last 1,000 available history lines.
  - [x] Preserve split resets across snapshots, distinguish cleared summaries and keep live pane files across clock changes.
  - [x] Suppress carried names after `/clear` and verify distinct names on `/resume`.
  - [x] Flush pending terminal bytes before snapshots and handle registry decoder failures.
  - [x] A stale session list withholds finished session summaries as well as live ones.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 10 — Session pane**
  - [x] Publish verified activity, progress and account details only for eligible shares.
  - [x] Check title changes and finished rows in `pane.spec.ts` and `pane-title.spec.ts`.
  - [ ] Verify the pane on a phone after reconnecting.

- [ ] **Lot 11 — Conversation masking**
  - [x] Screen previews, history, notices and labels under fresh local consent.
  - [x] Verify individual consent changes and rejected frames in `consent.spec.ts` and `masking-wire.spec.ts`.
  - [x] Mask credentials continued on the next line and name that limit in the agreement (`masking-lines.spec.ts`).
  - [ ] Review the masking notice and raw terminal warning on the workstation.

- [ ] **Lot 12 — Pairing renewal**
  - [x] Renew the pairing across sleep and outages while respecting expiry and local stops.
  - [x] Check lease changes and verification in `link-renewal.spec.ts` and `renewal-stops.spec.ts`.
  - [x] Keep the paired h2a family across version formats, so an update asks for nothing (`renewal-protocol.spec.ts`).
  - [ ] Verify renewal and recovery with the deployed site.

- [ ] **Lot 13 — Reconnection hold-off**
  - [x] Bound the wait after reboot and preserve it across unanswered admission attempts.
  - [x] Check the last millisecond before authentication in `link-holdoff.spec.ts` and `link-query-restart.spec.ts`.
  - [ ] Verify a restart after a workstation reboot.

- [ ] **Lot 14 — Refused start**
  - [x] Preserve the serving worker, grants and pending sends when another start fails.
  - [x] Check competing starts and stop confirmation in `refused-up.spec.ts` and `local-h2a-remote-up-return.spec.ts`.
  - [x] Show the reason of an unexpected stop on the status line.
  - [ ] Verify the refusal and stop messages from a second terminal.

- [ ] **Lot 15 — Control kept after a short link loss**
  - [x] Keep control suspended for 30 s after a link loss instead of releasing it after 200 ms (found by h2a on a9bfc02975).
  - [x] Accept no input before a complete fresh list.
  - [x] Release control on a withdrawn share, a stop, a kill, an ended session, an expired agreement or a lost clock qualification.
  - [x] Confirm a stop by `kill` only when the exit of that exact worker is proved.
  - [x] Word the status `enrolment-hard-expired`.
  - [x] Mistral review: `APPROVE`, no defect.
  - [x] In container, whole `tests/workstation`: 2,053 passed, 12 skipped and 1 failed; that one corrected in the test and replayed 22 of 22. Types and lint without error.
  - [ ] Replay the h2a tests on the new archive.

- [ ] **Lot N-2 — UAT**
  - [ ] Phone, real Claude session: terminal at the present, with timings.
  - [ ] Conversation, live text, what Claude waits for, older messages after the agreement.
  - [ ] Stop sharing and stop the link while text is arriving: nothing leaves afterwards.
  - [ ] Non-regression: terminal control and input, return after sleep and network change.

- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: this branch adds no `spec/BRANCH_SPEC_EVOL.md`.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [x] Retest UI, API and e2e: N-A, no change under `ui`, `api/src` or `e2e`.
  - [ ] Full cluster-mesh suite in the CI.
  - [x] Bump `packages/cluster-mesh` to `0.52.0` (`BRCV-EX5`).
  - [x] CI of #1358: the phone answer reaches the trunk through its entry point; both consumer lists follow.
  - [x] CI of #1358: the packed vectors expect the longer permission records (grant, `answers`, `words`).
  - [x] Phone answers, container trial after the review: 1,034 of 1,034 in conversation, 5 of 5 in phone-answers, `answers.spec.ts` green 3 more times, types and lint without error.
  - [x] Mistral review of the phone answers: `APPROVE WITH CHANGES`, D1 (invisible characters in the answerable card) corrected, D2 closed by the container run.
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK`, commit removal of `BRANCH.md`, push, and merge.
