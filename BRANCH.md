# Feature: Inbox notification scan with damaged alias rows (`fix/inbox-scan-malformed-alias`)

## Objective
- [ ] A damaged row in the alias log of a workstation no longer stops inbox notifications, and scan, read and pop agree on the owner of a legacy inbox.

## Scope / Guardrails
- [x] Scope limited to the alias reading and the inbox scan of `packages/cluster-mesh`, their regression spec and the `0.48.5` release lines.
- [x] Base `9b5c28451d`; its package tree is the one published as `0.48.3`. `0.48.4` is taken by `24be2dcbfe`.
- [x] No migration, no route, no new runtime dependency.
- [x] No repair of alias rows and no access to a live store.
- [x] Make-only workflow; `ENV=test-cm-inbox-scan` as the last argument.
- [x] All new text in English; no attribution trailer; no force-push.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `api/**`, `ui/**`, `apps/**` and `packages/remote/**`, except under an exception
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/remote/package.json`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRIS-EXn` in `## Feedback Loop` before touching any conditional or forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] `BRIS-FL1` — `acknowledge`: `0.48.5` is mirrored in `src/memory/host-entry.ts`, `tests/workstation/package-surface.spec.ts`, `tests/packaging/fixtures/selected/`, `package-lock.json`, `api/package-lock.json` and `packages/remote/package.json`.
- [x] `BRIS-EX1` — `attention`: `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json`. Reason: a version of cluster-mesh is written there; versions only. Impact: none on behaviour. Rollback: revert the commit.
- [ ] `BRIS-FL2` — `attention`: an alias index built by `0.48.3` is ignored until it is rebuilt; a running `0.48.3` process keeps its own reader.
- [ ] `BRIS-FL3` — `attention`: an unreadable first claim still lets the next valid claimant inherit the inbox, as in `0.48.3`.
- [x] `BRIS-FL4` — `acknowledge`: Mistral reviewed the last correction (old alias indexes) by reading; no correction requested.
- [ ] `BRIS-FL6` — `attention` (rule of installation): do not leave `0.48.3` and `0.48.5` programs on one store longer than needed; reopen the sessions after the install. With both on one store, one legacy inbox can in principle go to two sessions; the review found no such case in the real store as it was described.
- [ ] `BRIS-FL5` — `attention` (by reading): the three test commits and the decoder commit that follows them are red, as tests come before their code.

## AI Flaky tests
- [x] N-A: no AI provider in the tests of this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one correction, one test cycle.

## UAT Management (in orchestration context)
- [x] N-A: no UI change; synthetic notification poller and dispatcher only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Show the defect: the new tests fail on the broker of `origin/main`.
- [ ] **Lot 1 — The takeover**
  - [x] The last checks of an acquire in one place, without change.
  - [x] The answers of the workstation that name only the channel are read.
  - [x] The takeover, its order, its bounded wait and its audit event.
  - [x] The refusals: two open pages, another user, a workstation cut, a refused or abandoned request, two requests at once.
  - [x] Review `REVIEW-1343` (B1, B2, M1 to M5, m1 to m3) and lab `RESULTS` 14 and 15: close then acquire, one acquire at a time, records read only as answers, retirement without a frame back, withdrawal on every channel, a pending input that ends no grace, a drain that answers the waiting request, a workstation told away after one unanswered ping.
  - [x] The same requests against the workstation as cluster-mesh 0.48.3 runs it (`tests/fixtures/broker/mesh-workstation.ts`).
  - [x] The terminal stays (server need 1): a page in control that comes back after a short cut keeps its terminal, and one press gives control back (`tests/control-lost.test.ts`, `tests/control-workstation.test.ts`).
  - [x] Review `REVIEW-1343-r2`: the two B, the six M and the m, and the partial B2 and M1, each with a test seen failing first (`tests/control-page.test.ts` drives the real page).
  - [x] Partial M4 and M5 of `REVIEW-1343-r2`: the code is done (FL7, FL8, retired channels), and the tests count the frames from before the close of the page, read a refusal with the epoch of the channel during a request, and an identity named in part.
  - [x] Review `REVIEW-1343-r3`: B1, M1 to M4, m1 to m4 and the four partial items, each with a test seen failing on the broker before its fix (table below).
  - [x] Round 5, FL12 reversed: a session that leaves the list takes only what is its own (section « Round 5 » below).
  - [x] Round 6. Resolve the round 4 findings and partial cases, narrow W and bound workspace grace. See the Round 6 results below.
  - [x] Round 6. Apply an overlapping refusal while the same checked row is still current. Preserve a newer verified row.
  - [x] Round 6. Check already verified workspaces independently so an unanswered lookup cannot postpone another refusal or keep an unchecked session usable.
  - [x] Round 6. Verify that B gets a usable new challenge after a changed share on A, retains its own pending proof through W then R, and loses control on F in every state.
  - [x] Round 6. Apply a delayed refusal after timeout or failed credit and start the same 10 s deadline if a pending check times out offline. The three regressions failed at `e3eb90b488`. Withdrawal and workspace catalogue tests then passed 88/88.
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile lint-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote SCOPE="<files>" ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote ENV=test-remote-retake`: 1241 tests, 1144 pass, 97 skipped (databases and renders), 0 fail, at `3c00e766a2`; 1244 tests, 1147 pass, 97 skipped, 0 fail, at `7cbef30736` (round 5).
    - [x] `make -f packages/remote/Makefile test-remote-db ENV=test-remote-retake`: 41 of 41, then 57 of 57, at `3c00e766a2`; again at `7cbef30736` (round 5).
    - [ ] The unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — Review and acceptance**
  - [ ] Security review by another model family.
  - [ ] Phone screen in preprod, real workstation: take control, close the page, open it again, take control.
- [x] **Lot 5g — The small lot after the card** (one test seen failing first for each)
  - [x] A terminal shows once the output of now is there, never the lines of the past before it; an opening that lasts says how far it is and shows its lines to who asks.
  - [x] A text that waited for control answers no question that came meanwhile, nor does its return: it stays in its field, and the page says so there.
  - [x] The line of a tool call and what it asks for write out what an eye cannot see, as the card of a request does.
  - [x] What the card of a request opened closes by itself once the person has answered there, did nothing else there, and nothing is asked any more.
  - [x] A page whose link was cut tries again within four seconds while the person looks at it.
  - [x] Control is offered as soon as the terminal is back; a request made at once is not lost, and the page says when the site still keeps the control from before the cut.
  - [x] When the open session leaves the list, the list says which one, and whether it can be opened again.
  - [x] No empty place stays above the first message once the last older page came.
- [x] **Lot 5h — After the review of the small lot** (one test seen failing first for each defect)
  - [x] Nothing typed in the terminal leaves while an opening shows nothing yet, whoever has control, unless the person asks to see it.
  - [x] An opening whose last record never ends shows what came once nothing more comes, and says that its end can be missing.
  - [x] A text of the terminal answers no question that the screen does not show yet, and stays while the conversation is told again.
  - [x] A long opening is heard once, its share stays between 0 and 100, and the focus has a place at a cut and at its end; without the place of the output of now the page says so.
  - [x] A name and a line of a call are cut between two letters, never inside one that is written out.
  - [x] A request that bears the name of the one before is another question, and a gesture says that it stays when another one takes its place.
  - [x] A terminal that lost all of its output shows, empty, and says so.
  - [x] The keys stay in their place when the screen of an opening shows; read at 412 × 740.
  - [x] The title of a terminal has the focus while its screen is blank; the keyboard comes back with the screen, except from who went elsewhere.
- [x] **Lot 5i — After the trials of the small lot** (one test seen failing first for each defect)
  - [x] The lines of the past that a person asks to see let nothing in, by any way, until the output of now is there: the page says so over them, and what closes the keys ends by itself.
  - [x] Whoever takes control or types in the terminal before a conversation is known stays there: the page says that the conversation is ready, and one tap shows it.
  - [x] Nor does a text of the terminal that waited for control leave once the terminal opened again, or the terminal answer its program by itself. A message of the conversation and a stop do not wait for the lines of the terminal, and a message never answers a question of Claude.
  - [x] Who comes back to the page while the window of the passkey is still open can start over at once, and a proof that comes after all is still taken.
  - [x] A stop that never left says so, and what kept it: no control, or a text that was still leaving.
  - [x] A plan or another request that the workstation cut says that its rest is in the terminal; no name of a tool stands above a plan in place of a reason.
  - [x] The end of a line written at once, by a dictation or a paste, is in sight once the program has written it, unless a finger moved the lines.
  - [x] No sign of the French words of a long opening goes alone to the next line.
- [ ] **Lot 6 — Gate**
  - [ ] `make -f packages/remote/Makefile typecheck-remote` and `test-remote`.
  - [x] Captures of the browser gate at 1440, 768 and 412 px, in a light and in a dark browser.
- [ ] **Lot 9 — The statuses of the h2a pane** (branch `feat/remote-screen-ds-pane`, contract of the pane version 2)
  - [x] Each figure that a workstation measures is read by itself: one that is wrong is dropped, never its row, and what is absent is not shown.
  - [x] One sign for each state, the first that fits, as in the pane. It has a name and a shape, never its colour alone; red is the one that needs the person.
  - [x] A row says the short name of the model, what is left of the context and of the quota, and when the session last went forward. A finished one keeps its last line, its model and its time.
  - [x] The list has the whole height of its column at every width. On a phone it takes the place that the card under it leaves, and its rows have 24 px more.
  - [x] Read at 360 px and at 768 px, with one session for each sign and the longest texts that a row can hold.
  - [x] A row also says the seat, the gateway, the model that answered in place of the one that was asked, the waiting messages and the jobs, none included. The list says once that they are not live.
  - [ ] The site relays these fields (stp-apps). Until then the touch tests add them to the list that the page reads.

## `REVIEW-1343-r3`: finding, commit, test
Each test was run on the broker before its fix and failed there, then passed with it (targeted runs of `tests/control-withdrawal.test.ts`, `tests/control-records.test.ts`, `tests/control-requests.test.ts`).

| Finding | Commit | Test |
|---|---|---|
| B1: a list-only withdrawal left a grant and a held acquire valid. Also R2 B1, partial | `e7c0ddc394` | `a session that leaves the list takes every grant even with no channel of it…`, never opened and forgotten among 256 channels (`f6cc346a82`) |
| M1: an opt-out then a removal revoked twice | `e7c0ddc394` | table, withdrawn × removal and withdrawn × omission, with a grant taken again in between (`9c632a84cc`) |
| M2: one removal released another removed session; a failed release could end in an error. Also R1 M4, partial | `e7c0ddc394` | `sessions that leave one list end first…`, frames counted from before the list, a third terminal, the release written or not (`f6cc346a82`) |
| M3: a new link unmasked a withdrawn row. Also R1 B2, partial | `e7c0ddc394` | table, withdrawn × redial: an open while away and none at admission, the other terminal resumes (`9c632a84cc`) |
| M4: a challenge given again lost its share revision; absence matched any share. Also R1 M1, partial | `41cefc4649` | `a challenge, also one given again after a failed passkey, holds only for the share it was given under`, both ways |
| m1: churn evicted a close that waited | `7a44ecb9a9` | `a close that waits goes in time, whatever number of channels end meanwhile`, also with every close waiting |
| m2: a list removal read as a confirmed opt-out | `e7c0ddc394` | table, shared × removal and shared × omission: an exit with no cause (`9c632a84cc`) |
| m3: a delayed refusal reached a channel opened again under the same number | `42daead7de` | `an input of a channel closed and opened again under the same number is not refused on the new one`, at both waits |
| m4: the specification described the former handshake | `4a2d29b25c` | N-A: text, `BRTC-FL6` |
| Found here: since B1, a failed check of a workspace kept its session withdrawn until the workstation named it | `95a649658a` | `withdrawal table: a check of its workspace that passes again…` |
| Behaviour decision, withdrawn rows: no test read both flags on a page | `0fa37bf3fd` | table, the withdrawn cells whose row is still listed |
| Behaviour decision, list removal: no test bounded the close in time; R2 M4: its viewer had no grant to lose | `3c00e766a2` | the M2 test at 4.999 s then 5 s; `after a close of the site…` checks the grant of the owner |

## Round 5: FL12 reversed, state
- Done in `7cbef30736`:
  - R takes only what is the session's own: its pages and channels (as before), its leases and held requests with them, its passkey steps (the ceremonies of that session) and its tickets. Each connection keeps the sessions that a list left since its last passkey on them (`left` of a browser); its grant covers them no more, and only a passkey on one of them lifts it. Every check of a grant on a channel reads it: the acquire, the challenge path, the last checks of a request, the input and the other operations. Past 4096 such sessions on one connection, its grant goes whole.
  - At the round 5 head, every grant still went on a withdrawal on a channel (superseded by round 6, `BRTC-FL13`), an emergency stop (`killAll`) and `revokeShare`. New: a dial with the node id of a known node under another key or owner, in the same mesh and tenant, with or without the old link, calls `invalidateAuthorizations('workstation-replaced')`; before, it took nothing.
- Security check: no case found where the grant kept for B lets a page act on B after B lost its rights. B loses them by leaving its list (its own drop, the same path), by a withdrawal, a kill or another identity (every grant), or by a change of its share, which every operation checks on its exact identity as before. A passkey proof names its challenge (`targetId`), so a proof given for a session that left serves no later step.
- Tests, each new or changed one seen failing on the broker of `b6c6e1ab7a` first:
  - `tests/control-withdrawal.test.ts` on the old broker: 23 tests, 10 pass, 13 fail, each for the old rule (an invalidation, the grant or lease of the other session gone, the release of the third terminal sent at once, the held request on the other session ended), and `another key: every grant goes` (nothing went on another identity). With the fix: 23 of 23.
  - The B1 and M2 tests stay, under the new rule: B1, the session that left asks its own passkey when listed again, also never opened or forgotten among 256 channels; M2, the session still listed keeps its lease and grant, nothing goes back at once, and both removed channels close at 5 s.
  - Targeted, `tests/control-*.test.ts`, `tests/r3-acceptance.test.ts`, `tests/broker.test.ts`: 330 tests, 308 pass, 22 skipped (databases), 0 fail. `typecheck-remote` and `lint-remote`: exit 0.
  - Full `test-remote` at `7cbef30736`: 1244 tests, 1147 pass, 97 skipped (databases and renders), 0 fail. `test-remote-db`: 41 of 41, then 57 of 57, exit 0; no container or volume left.
- Open at the round 5 head were the FL13 decision, FL14, the CI gates and Lot 2.

## Round 6

- [x] Pushed and tested code at `c33d4b294b7756005a1dae4e68affe5736b78464` on `origin/fix/remote-retake-control` for [PR #1343](https://github.com/rhanka/sentropic/pull/1343/commits). The final commit adds only this report.
- [x] All five partial findings in `REVIEW-1343-r4` are mapped below. Unless named otherwise, the tests are in `packages/remote/tests/control-withdrawal.test.ts`.

| Finding | Commit | Regression test |
|---|---|---|
| B1, R3 B1 and R2 B1 | `d310efc0bf`, `019e3220ba` | Failed credit and stopped watch both preserve a confirmed removal. Open and resume fail offline and before the first list on redial. After credit failure B resynchronizes and accepts input. Also covers omission after a channel 1 error. |
| B2 and R1 M1 | `e9d02788c4`, `e3eb90b488` | `control-requests.test.ts` changes revision, generation, incarnation or operability during consume intent, proof and consumed audit. A gets one refusal and no grant. A change before consumption leaves the proof unspent. B requires a fresh challenge and successfully uses it. |
| M1 and R1 B2 | `bbe0881349`, `019e3220ba` | Snapshot part → W → end, pending verification, omission and genuine relisting. A later W still names the SID. |
| M2 and R1 M4 | `dbb91c3358` | The first loss notification fails. Neither removed channel closes at 4,999 ms. Both close at 5,000 ms and C can type. |
| M3, resolved in round 5 | `7cbef30736`, `e3eb90b488` | B keeps its passkey challenge between polls and during proof when A receives W then R. |
| M4 and R1 B2 | `13ae7e1482` | After 4,096 other departures, A stays masked through redial until a later upsert. |
| m1 | `44adbb2742` | Both pages get one opt-out exit even on a refused open. `broker.test.ts` and `control-workstation.test.ts` also check the exact response. |
| m2 | `c5f2c21a6d` | The RM-S line in §10.2 must contain `same user, tenant and mesh can take control from a departed holder`. Text check failed before and passed after. `control-takeover.test.ts` covers both the exception and the live holder. |
| m3 | `7ee73dd646` | One list removes A immediately and B on refusal. C gains control between them and keeps it. A legal delta after refusal causes no second drop. |
| FL13 and global revocation | `b34664b619`, `e3eb90b488` | Exclusion and opt-out precede R by 400 and 1,200 ms. Only A loses its rights. A new key or owner, emergency stop and explicit withdrawal each advance the fence once and release B in every state. |
| State table | `e93711ebfa`, `956fc51779`, `019e3220ba`, `e3eb90b488` | Every state covers W, R, N, C, D, O, S, T, V, G, X, E and F. Tests check both wire forms, pending tickets and proofs, the fence, delayed closes and surviving input. |
| Workspace refusal and grace | `577c0e7119`, `efd82325af`, `f7415ab1f7`, `e36ea043dd` | `workspace-verifier.test.ts` distinguishes a query error from missing or malformed evidence. A miss retains only checked rows and existing control. Repeated misses never extend 10 s. No new grant, approval or preview. |
| Overlapping checks | `e24780d609`, `01b736a44f`, `1c58814355` | Continuous lists, slow workspaces, catalogue failure and newer verified rows preserve independent deadlines and immediate refusals. |
| Late answers and offline checks | `c33d4b294b` | Refusal after timeout or credit failure drops the retained row immediately. A newer success prevails. A check that times out offline withdraws at 10 s. |

**Verification**

- [x] Replayed `control-requests.test.ts`, `control-withdrawal.test.ts` and `workspace-verifier.test.ts` against the broker and verifier from `bb505da842` in container scratch. Of 261 tests, 217 passed and 44 failed, including all three B2 waits. At `e3eb90b488` the same 261 passed.
- [x] Added four timing cases at `e3eb90b488`. Three reproduced an incorrect retained lease and one protected a newer success. After the fix, `control-withdrawal.test.ts` and `workspace-catalogue.test.ts` passed 88/88.
- [x] `typecheck-remote`, `lint-remote`, `make scope-check` and `harness verify --category static` passed.
- [x] Ran `make -j1 -f packages/remote/Makefile test-remote test-remote-db ENV=test-remote-retake-r6` with the existing pinned images, pulls disabled, one test worker and a dedicated migration directory.
- [x] `test-remote` reported 1,297 tests, 1,200 passed, 0 failed and 97 skipped. Of these, 92 require databases and five require the separate manifest renders.
- [x] `test-remote-db` passed 41/41 copy tests and 57/57 database tests with zero skipped. Migration and replay both passed. Exit status was 0.
- [x] The final run sampled a minimum of 48.24 GiB free on `/`. No test container or network remained.

**Open work**

- [ ] Conductor — CI and interoperability, independent security review and merge decision. The h2a MCP was disconnected, so the builder could not dispatch independent reviewers.
- [ ] Owner and conductor — preprod phone trial with the real workstation and a separate production decision.
- [ ] ds — remeasure the phone delay and retry behavior (FL1), detect half-open sockets (FL4) and distinguish offline indications (FL9).
- [ ] sentropic — handle crossing or overflow closes at the workstation (FL8), bound recovery after a missing reply (FL10), check late-pong replay (FL11) and resolve node and SID scope ambiguities (FL14).

## Merge with main 9b5c28451d

- [x] Reproduced all three failures at `32aa73ee3a` in the two files below. Of 14 tests, 11 passed and 3 failed.
- [x] **(b) `control-page.test.ts:41` — first press lost.** On a new connection, `term.opened` starts the page's wait for epoch 7. With the former connection still holding the lease, #1343 reports the loss after either `err not-controller` or `term.in.synced`. Main's page clears `syncing` on loss but clears `settling` only on a forwarded `term.in.synced`. Neither path forwards one. The page accepts the press but never sends the second acquire. An already known loss can still precede sync, so only a final answer can end the wait.
- [x] **(a) `workstation-cut.test.ts:205` — page cut.** Main expected an immediate loss at open, a refusal and a 30 s wait. #1343 deliberately waits for the workstation's answer before offering “Take control again”. With the old channel still on this link, the same user can then take over on the first authorized press within grace.
- [x] **(a) `workstation-cut.test.ts:238` — workstation cut during sync.** The replacement link repeats the unfinished sync. Its open alone cannot establish loss either. Once it answers, the old channel is gone, so the broker must refuse the first request during grace. The page must show that answer and allow a fresh press.
- [x] Two additional probes reproduced (b) on `err not-controller`. If the lease ended before resume, the page received an early loss and no final answer. If only the workstation reconnected and the lease survived, its refusal caused a release with no indication that sync had ended. Both left the next press waiting.
- [x] Neither sequence implicates withdrawal, authorization, grant decisions or workspace grace. The present-output gate from #1351 stays in force. No input can leave during the wait or be replayed after it.
- [x] Moving the two presses after the answer exposed (b) in both cases too. The first left the workstation at `release`, the second left the page at “Requesting control…”.
- [x] The broker marks the final loss with `syncEnded` on the browser hop only. The terminal waits for that marker or `term.in.synced` for the same epoch. Only an explicit control request can leave. The tests cover early loss, a marker from the workstation, the wrong epoch, refusal and success, and keys typed during the wait.
- [x] Ran the four gates in order under `nice -n 19` with `ENV=test-remote-retake`, one worker and existing pinned images with pulls disabled. Typecheck and lint passed. Full `test-remote` ran 1,384 tests with 1,287 passed, 0 failed and 97 skipped (92 database and 5 render tests).
- [x] `test-remote-db` passed 41/41 copy tests and 57/57 database tests, with no skips. Migration and replay both passed. No container or network from the run remained.
- [x] **(a) `phone.browser.ts:450` — phone cut.** [CI at `04932e55ab`](https://github.com/rhanka/sentropic/actions/runs/51646452914/job/159643236617) passed 71/72. Only the phone disconnected. The workstation answered input sync on the same link, so #1343 lets the same person take over during grace. The new connection needs its own passkey. The test tapped “Take control again” and waited for a refusal without confirming that passkey. The workstation grants by default.
- [x] The phone test now confirms the passkey on the first tap and checks both workstation answers. A grant lets only the next deliberate key through. A real `refused-held` during grace still shows `control.refused-kept`, keeps the keys closed and offers another try.
- [x] Phone follow-up on `kiri` with local images, pulls disabled, `nice -n 19` and one worker. Typecheck and lint passed. `control-page`, `workstation-cut`, `terminal-control`, `control-takeover` and `terminal-opening` passed 67/67. `test-remote-login` passed 73/73 with the added case. Neither run skipped a test. No change to `src/ui`.
- [ ] ds review of `packages/remote/src/ui/terminal/view.ts` under `BR1343-EX2`. Independent review remains with the conductor because h2a MCP was disconnected.
  - [x] Isolated worktree `tmp/cm-inbox-scan` from `9b5c28451d`.
  - [x] Failures reproduced on the base with tests first (author run).
- [x] **Lot 1 — One reading of the alias log**
  - [x] Strip leading NUL bytes only; require `instance`, `legacyInstance` and `at`; the earliest claim wins.
  - [x] Scan one stable alias revision, count the skipped rows and refuse on an uncertain read.
- [x] **Lot 2 — Old alias indexes**
  - [x] An unmarked alias index falls back to the full log until it is rebuilt.
- [x] **Lot 3 — Release `0.48.5`**
  - [x] Package version and changelog.
  - [x] Other mirrors of the version (`BRIS-FL1`, `BRIS-EX1`).
- [x] **Lot N-2 — UAT**
  - [x] N-A.
- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: no `spec/BRANCH_SPEC_EVOL.md` in this branch.
- [ ] **Lot N — Final validation**
  - [x] Author run on the sources before the commits: `local-h2a-inbox-scan.spec.ts` 28/28, strict types and lint.
  - [x] Run after the version mirrors: `package-surface.spec.ts` 4/4, `local-h2a-inbox-scan.spec.ts` 28/28.
  - [x] Mistral's review of the last correction (`BRIS-FL4`).
  - [ ] CI: `memory-service.spec.ts`, which needs a packed package (3 tests skipped locally).
  - [ ] CI: `h2a-registry-entry.spec.ts`, which needs `@sentropic/mcp-platform` (not resolvable locally).
  - [ ] Typecheck and lint through `make`.
  - [ ] PR with this file as body.
  - [ ] Branch CI green.
  - [ ] Remove `BRANCH.md` before merge.
