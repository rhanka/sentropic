# Feature: Read, answer and restart Claude sessions from Remote (`feat/remote-phone-answers-0530`)

## Objective
- [ ] From Remote, a person reads the conversation of a shared Claude session running on their workstation, sees what it writes and what it waits for, and opens its terminal at the present; the workstation decides what may leave.
- [ ] The phone in control answers a pending request of that conversation once, without a keystroke or a permanent permission.
- [ ] When the owner turns it on, Remote comes back by itself after a restart or an outage with only the shares still granted; it is off by default, and a local stop, a revocation or the hard expiry cancels it.

## Scope / Guardrails
- [x] Scope limited to `packages/cluster-mesh`, the structured chat specification (`BRCV-EX4`), the release versions (`BRCV-EX1`, `BRCV-EX7`) and the Remote unlock test (`BRCV-EX3`).
- [x] No migration, no route, no new runtime dependency.
- [x] Make-only workflow; `ENV=test-cm-conversation` as the last argument; heavy gates run in the CI.
- [x] Join the lots in the isolated worktree `tmp/cm-join` with `ENV=test-cm-join`.
- [x] The automatic start was developed in the isolated worktree `tmp/cm-autostart-pr` with `ENV=test-cm-autostart`.
- [x] The root workspace is reserved for user dev/UAT (`ENV=dev`); test campaigns run on dedicated environments, never on root `dev`.
- [ ] UAT qualification is commit-identical to the branch under qualification.
- [x] All new text in English; no attribution trailer; no force-push; no merge to main from this session.
- [ ] Commits of at most 150 changed lines: not met for 4 of 190 non-merge commits before this plan (largest 252), nor for the commit that replaces the inherited plan.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json` and `api/package-lock.json` for the cluster-mesh workspace version only (BRCV-EX1, BRCV-EX5, BRCV-EX7)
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
- [x] `BRCV-EX7` — `attention` The root and API package locks mirror the cluster-mesh workspace version for `0.53.0` under `BRCV-EX1`. Only the linked version changes. Restore the previous version in both locks to roll back. The Remote candidate pin (`BRCV-EX6`) still names `0.52.0` and does not change in this join.
- [x] `BRCV-EX5` — `attention` The root and API package locks mirror the cluster-mesh workspace version for `0.52.0` under `BRCV-EX1`. Only the linked version changes. Restore the previous version in both locks to roll back. The Remote candidate pin follows under `BRCV-EX6`.
- [x] `BRCV-EX6` — `attention`: `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the Remote package pins the version of cluster-mesh, and `packages/remote/Makefile` compares the two. Impact: that version string only, no dependency change. Rollback: revert the commit.
- [x] `BRCV-EX3` — `attention` (CM-CI-3) — `packages/remote/tests/browser-gate/unlock.browser.ts`. The socket can hide the banner before the recovery POST completes. Wait for the reply and its visible confirmation within the same deadline. Test only. Revert this patch to restore the banner-only wait.
- [x] `BRCV-EX4` — `attention` Update section 7.6 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` with A1 as requested in the answer contract. The change documents Claude's one-time choices and the link limit. Revert the section with the grammar to roll back.
- [x] `BRCV-EX1` — `attention`: `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the CI asks for a version bump of cluster-mesh and these files mirror that number. Impact: version strings only, no dependency change. Rollback: restore `0.48.3` in the three files.
- [x] `BRCV-EX2` — `attention` The comments leaf needs to admit the current cluster-mesh release. Raise its ceiling to `<0.54.0` in `packages/cluster-mesh/src/modules/catalog.ts` and test the new boundary in `packages/cluster-mesh/tests/modules/registry.spec.ts`. Restore the previous ceiling and test to roll back.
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
- [ ] `BRCV-FL13` — `attention`: the branch is stacked on `integ/cluster-mesh-0520`, which is not on `main`.
- [ ] `BRCV-FL14` — `attention`: the h2a host still needs the two worker dispatches, and the user service needs the updated package.
- [ ] `BRCV-FL15` — `attention`: 0.52.0 and older readers reject a version 4 share list; upgrade the service and every reader together.
- [ ] `BRCV-FL16` — `attention` (join): every automatic start of the worker, even with its terminals still running, asks for a new agreement before a phone answer; a link loss alone does not.
- [ ] `BRCV-FL17` — `attention` (join): an agreement recorded by a 0.52.0 command while a 0.53.0 worker serves does not show the notice about answers; this mix of versions is not covered by a test.
- [ ] `BRCV-FL18` — `attention` (join): the import rule of the local service now names what the automatic start needs: three small files when the service starts, the worker code only when `remote` is stopped. To confirm in review.

## AI Flaky tests
- [x] N-A: no AI provider in the automated tests of this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Rationale: one package and one test cycle; side branches are joined into this one.

## UAT Management (in orchestration context)
- [ ] The owner opens on a phone a shared Claude session with a long history: terminal at the present, conversation, live text, older messages after the agreement, then stop sharing.
- [ ] UAT is performed on the integrated branch only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Started from `origin/main` at `fab25f9dcd`; `origin/main` at `7c1d3b4714`, `9b22468562` and `9b5c28451d`, merged in.
  - [x] Scope validated: before `BRCV-EX1`, every file of `origin/main...HEAD` is under `packages/cluster-mesh`.
  - [x] Automatic start: base `a9bfc02975`, scope boundaries declared, no exception needed.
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
  - [x] Replay the h2a tests on the new archive. Done on 25/12: lh09 31 of 31, lh09-host 9 of 9, r50 4 of 4, the two tests seen red once green 10 times of 10.

- [x] **Lot 16 — Automatic start: supervision, pairing and shares**
  - [x] A private switch, off by default, pinned to the chosen pairing; local activation needs a confirmation and a qualified clock.
  - [x] The user service supervises the worker, and `disable remote` stops it.
  - [x] A share moves to a new terminal only after its unique conversation owner is verified twice; withdrawals stay in force.
  - [x] Old grants migrate with one command only when their site is proven, and are refused otherwise.
  - [x] Worker entry points, README, specs and fixtures with fakes.
  - [x] Lot gate:
    - [x] On the original work over `0f7611dd32`: `auto-` specs 107/107 in container, neighbouring specs 349 passed.

- [ ] **Lot 17 — Automatic start: review**
  - [x] Mistral review: `REQUEST CHANGES`.
  - [x] M4: the share list keeps its format while a withdrawal remains, and revoking every grant keeps the withdrawals.
  - [x] m4: the drain latches before cancellation.
  - [x] m5: activation keeps a second private copy of the stop paths.
  - [x] m6: the README warns that older readers may show `shares=0`.
  - [x] Second Mistral review: `REQUEST CHANGES` on M5 only (a failed latch write in the drain), corrected.
  - [x] Third Mistral review of M5 and of the stop on a slow disk: `APPROVE WITH CHANGES`, its Defect 1 (a stop during an interactive `up`) corrected.
  - [x] On its final tree (`93a59dd9e9`), in container: `auto-` 112 passed, `local-h2a-remote` 37 passed and 1 skipped, `local-control` 12 passed, last write 3 runs of 4 passed.

- [ ] **Lot 18 — Phone answers, control grace and automatic start joined (0.53.0)**
  - [x] Resolve the merge of `feat/workstation-auto-start-0530` (`93a59dd9e9`) so that both sides keep their behaviour.
  - [x] A suspended control waits behind a share check that could not finish; a refused share ends it at once (`auto-control.spec.ts`, `catalogue-list.spec.ts`).
  - [x] A session that came back by itself is read only for answers until a new agreement and a live control (`auto-answers.spec.ts`).
  - [x] `answers.off`, `down`, `kill` and `disable remote` each take back a pending answer and stop only what they say (`auto-answers.spec.ts`).
  - [x] `disable remote` no longer reports success while a worker opened by hand may still run (`auto-module.spec.ts`).
  - [x] The public link also closes a moved share on an exclusion of its former ID (`auto-move.spec.ts`).
  - [x] Three specs follow the automatic start: a kill with no share left to deny, the installed copy and the import rule of the local service (`link-durable.spec.ts`, `local-service.spec.ts`, `local-unit.spec.ts`).
  - [x] `conversation/link-stop.spec.ts` no longer waits for an exact number of events, which a resume can skip.
  - [x] README and CHANGELOG: new agreement after an automatic start, share list version 4, way back to 0.52.0.
  - [ ] Whole `tests/workstation`, types and lint in container on the joined tree.
  - [ ] Independent review of the join.

- [x] **Lot 19 — Remote review fixes (0.53.0)**
  - [x] Close open terminals on exclusion of a former ID or a conclusive refusal, including idle terminals and those without credit.
  - [x] Check the previous worker directory on repeated disable and report a failed share purge.
  - [x] Check both import quote styles, the 10 s limit on repeated unfinished checks and answers after a move to a new session ID.
  - [x] Reserve a publication and its bytes before writing a phone answer. Refuse with `not-taken` when credit runs out (`conversation/answers.spec.ts`, `conversation/credit.spec.ts`).
  - [x] Close an idle terminal on the first check after a watch restart and publish withdrawals made during the index write (`auto-move.spec.ts`).
  - [x] Confirm a cancelled handoff after worker exit, preserve purge failures and remove both stop addresses only after confirmation (`auto-module.spec.ts`).
  - [x] Send `down` and `kill` to the listener at the address even before it publishes its record. Keep PID checks for fallback signals (`auto-module.spec.ts`, `conversation/stop.spec.ts`, `refused-up.spec.ts`).
  - [x] Repeat the entire stop on disable and retry. Recover only the address, ignore dead owners, preserve later activations and keep the switch if saving the only copy fails (`auto-module.spec.ts`).
  - [x] Verify worker exit, serving closure, shares, handoffs, authority and clock removal. Refuse on storage errors and never bypass the serving lock (`auto-module.spec.ts`, `link-runtime.spec.ts`).
  - [x] Recheck exclusions after the index write and clear journal reservations on attach and restart (`auto-move.spec.ts`, `conversation/credit.spec.ts`).
  - [x] Local stop review passed 607 tests in 28 named repository specs and 24 temporary socket tests against 0.48.5, 0.51.0, 0.52.0 and the integration worktree. No skips or longer timeouts. The separate TypeScript check reported the same 105 errors as `c97eb21426`, none in the edited files.
  - [x] Verify the worker before signalling, retire stale addresses and keep a stop across startup (`local-h2a-remote-runner-lock-reclaim.spec.ts`, `refused-up.spec.ts`, `auto-module.spec.ts`).

- [ ] **Lot N-2 — UAT**
  - [ ] Phone, real Claude session: terminal at the present, with timings.
  - [ ] Conversation, live text, what Claude waits for, older messages after the agreement.
  - [ ] Stop sharing and stop the link while text is arriving: nothing leaves afterwards.
  - [ ] Non-regression: terminal control and input, return after sleep and network change.
  - [ ] After a restart with automatic start on: the shares come back, the cards have no choices, then a new agreement and control allow an answer.
  - [x] Automatic start: N-A for the web app, the Chrome plugin and the VSCode plugin, no change there.

- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: this branch adds no `spec/BRANCH_SPEC_EVOL.md`.
  - [x] README documents automatic return.
  - [x] Release note: section `0.53.0` of `packages/cluster-mesh/CHANGELOG.md`.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [x] Retest UI, API and e2e: N-A, no change under `ui`, `api/src` or `e2e`.
  - [ ] Full cluster-mesh suite in the CI.
  - [x] Bump `packages/cluster-mesh` to `0.52.0` (`BRCV-EX5`).
  - [x] Bump `packages/cluster-mesh` to `0.53.0` (`BRCV-EX7`).
  - [x] CI of #1358: the phone answer reaches the trunk through its entry point; both consumer lists follow.
  - [x] CI of #1358: the packed vectors expect the longer permission records (grant, `answers`, `words`).
  - [x] Phone answers, container trial after the review: 1,034 of 1,034 in conversation, 5 of 5 in phone-answers, `answers.spec.ts` green 3 more times, types and lint without error.
  - [x] Mistral review of the phone answers: `APPROVE WITH CHANGES`, D1 (invisible characters in the answerable card) corrected, D2 closed by the container run.
  - [ ] Real trial of the automatic start in the lab.
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK` and publication is approved by the owner, commit removal of `BRANCH.md`, push, and merge.
