# Feature: Remote survives a short database outage (`fix/remote-db-outage-resilience`)

## Objective
- [x] Keep grants fenced during an outage and allow fresh control only after the same broker proves ownership again.

## Scope / Guardrails
- [x] Merged `origin/main` at `d5e4dedd48` after #1355 and retargeted draft #1356 to main. One branch, one test process, pinned local images, no public ports, `ENV=test-remote-dboutage`. Production needs owner approval.

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `packages/remote/src/main.ts`, `packages/remote/src/server/**`, `packages/remote/src/audit/**`, `packages/remote/src/broker/**`, `packages/remote/src/health/probes.ts`, `packages/remote/src/ui/catalogue/conn-state.ts`, `packages/remote/tests/**`, `packages/remote/README.md`, `packages/remote/Makefile`, `packages/remote/deploy/sql/step-up-schema.sql`, `packages/remote/equivalence.json`
- **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `packages/cluster-mesh/**`
- **Conditional Paths**: none

## Round 2
- [x] Reproduce the isolated backend stall. At `46c5cbde1c`, `server/broker-generation.ts:212,226-232,350,514-522` allows five seconds for the one socket after two seconds of waiting, past the request's 5.9 s cap. The PostgreSQL test saw 503 at six seconds, and the late-result test saw no discarded client.
- [x] Check the workstation at `server/trunk-v1.ts:841-844`. Round one already makes this refusal retryable at line 474. Cover absent authority independently of expired authority and check retryability on generation drift.
- [x] Bound checkout and heartbeat together at 1.5 s, discard the failed connection and retry once with its own clock sample. The SQL still requires the same generation, boot and running state. Schedule two seconds from the last request so two attempts finish by five seconds, within 5.4 s even at maximum UTC uncertainty.
- [x] With two 1 s attempts, the three-second database lock ended after both attempts failed and the grant was lost. With 1.5 s attempts the key reaches the workstation. The isolated ten-second stall preserves all three keys on the same grant and the delayed PostgreSQL result never merges.
- [x] Record lease loss in the journal and audit. The PostgreSQL tests initially found null causes. They now read `no-answer` after connection refusal, `superseded` after takeover and `timeout` after ten seconds of silence. A runtime test checks `clock` when the clock is unavailable. A failed audit append carries its reason to the next durable probe.
- [x] Exercise `resume-after-unclean` after ten seconds of silence with an existing restriction. A fresh durable probe restored the writer. The latch held until the passkey succeeded. Both the broker generation and boot ID stayed unchanged.
- [x] Run the serial gates at `c82588d0db` and check the draft against main. The test containers and the copy network are gone.

## Feedback Loop
- [x] Baseline references below are relative to `packages/remote/src` at #1355. The lab journal shows `audit-saturated` and repeated `audit-unavailable` while diagnostics say audit is up.
- [x] 1. `server/trunk-v1.ts:767-777,910-921` turns lookup errors into identity mismatch and revocation respectively. Line 809 returns after a duplicate, lines 812–816 and 952 set timers, and 866 is a grant count. The unconditional final refusal at 474 affects the timeout at 816 and missing authority at 827. Lines 1270–1278 also mark temporary authority loss final.
- [x] 2. `audit/broker.ts:249-252,276-279,316-327` fences even on asynchronous outcomes. `broker/operation-authorizer.ts:129-137,236-245` has a separate health flag. `main.ts:828-836,980-987` resets only on a failed authorizer flag and sink readiness via startup or mutation checks. `audit/pg-sink.ts:95-103` can itself require a successful append.
- [x] 3. `health/probes.ts:69-83,95-105,115-117` deliberately keeps the sole replica reachable. Use private `/readyz/control` for alerts and keep recovery and liveness accessible.
- [x] 4. `main.ts:1090-1098` ignores flush and marker failure and skips pending or superseded drains. `server/broker-generation.ts:37-47,71-75,578-587` leaves a running predecessor on failure. `audit/broker.ts:20` only declares the event. The CLI forces exit after 15 s at `main.ts:60,1129`. Line 1122 handles supersession. Log a fixed reason locally too, since the same outage can prevent storing the receipt.
- [x] 5. `main.ts:661-682` compares only across a heartbeat. `server/control-state-store.ts:536-539,628-644,665-671` can merge a restriction first or observe a committed permit before its local clear. Keep #1355's stable challenge on unchanged rows.
- [x] 6. `broker/broker.ts:827-883,1056-1065` calls any unconfirmed generation superseded and labels every restricted browser error killed. Pass the actual refusal and `conn.state.lastStop` to the page. Store optional display history separately from mutable `updated_at`. Deploy the additive SQL before the server.
- [x] Pure silence requires no durable latch. `main.ts:624-648` currently writes one on non-hard authority expiry. Fence locally until the conditional heartbeat (`server/broker-generation.ts:54-57`) proves the same generation, boot and running state inside its original deadline. Zero rows permanently fence the old server. The successor waits seven seconds for all earlier authority (at most 5.9 seconds) and requires owner recovery after a running predecessor. Never clear a latch on heartbeat.
- [x] BRDB-EX1. Update only the package Makefile's exact PostgreSQL test count so new cases run under the existing gate. Revert together with those cases.
- [x] BRDB-EX2. The relocation contract in `tests/relocation-equivalence.test.ts:128-141` flagged nine changed files. Refresh just their pins in `equivalence.json` alongside the code and test changes.
- [x] A transient heartbeat failure can strand a page opened before the watchdog fires. Republish on reconfirmation. Reject malformed authentication before lookup as `invalid-record`. Both regressions reproduced, then passed in the serial suite.
- [x] An audit probe won by `/startupz` also needs to notify live pages. Reproduced with a timed-out input receipt. All 60 focused runtime, trunk and relocation tests passed after the fix.
- [x] Two further negative checks caught a takeover reported as a temporary disconnect. Send `broker-superseded` on the last `conn.state` only after a definitive lease loss. Preserve the terminal error vocabulary.

## Recovery evidence
- `tests/migration-job-pg.test.ts:275-355` blocks only the heartbeat PID before it takes a row lock and independently holds delivery of a committed response past the retry.
- `tests/migration-job-pg.test.ts:357-470` refuses new PostgreSQL connections, races a real second broker against a blocked heartbeat, exercises recovery after a full outage, revokes audit INSERT and clean marker UPDATE, and blocks enrolment reads. The tests use the HTTP and WebSocket routes, signed workstation authentication and a test identity provider for the passkey proof.
- `tests/migration-job-pg.test.ts:471-524` holds locks on all application tables. A 3 s lock can delay one still-authorized key. After longer losses the workstation must acquire a new epoch and no input crosses into it. The 10 s case attempts keys at 2, 6 and 9 seconds and checks readiness and liveness while locked.
- `tests/main-startup.test.ts:889-1000` covers NB-1 to NB-4 with both stores. A refresh or permit reload that discovers a new restriction fences the current ceremony. A heartbeat that sees our committed permit before its response leaves the ceremony valid. A revocation alone, a failed heartbeat followed by a changed row, and a replacement during the ceremony all deny stale recovery.
- `src/broker/protocol.ts:194-204,221-229` defines optional `conn.state.lastStop` as `{ reason: "owner-kill" | "recovery", at: <epoch ms> }`. Store only the last recorded owner kill or detection of required recovery. Quarantine alone and connectivity loss do not create history. No timestamp is inferred from older rows without this metadata.

## Plan / Todo
- [x] Test failed entry, activation and sweep in `trunk-v1.test.ts` and preserve definitive denials on real answers. Five failures before the change, all 23 trunk tests passing afterwards.
- [x] Add PostgreSQL entry and controlled input cases for 3, 5 and 10 second locks in `migration-job-pg.test.ts`.
- [x] Exercise refused connections, competing claim and passkey recovery in `migration-job-pg.test.ts`.
- [x] Fence stale authority and verify renewal, clock and hard expiry in `broker-generation-r4.test.ts` and `main-startup.test.ts`. All 37 focused lease and runtime cases passed.
- [x] Probe a saturated writer with a durable receipt and cover concurrent failures in `audit-saturation.test.ts`. Passed all 36 focused audit and authorization cases.
- [x] Verify discovery, permit ordering and unchanged challenges in `main-startup.test.ts`. Three regressions reproduced before the fix, all 27 runtime cases now pass.
- [x] Report control readiness and stop reasons. Check wire parsing in `conn-state-ui.test.ts` and PostgreSQL replay in `control-state-schema-pg.test.ts`. Preserve the workstation epoch across test reconnects.
- [x] Record conditional clean drain outcomes in `main-startup.test.ts`. Check the database receipt after UPDATE is revoked. All 68 focused tests passed, including a kill over an earlier recovery latch.
- [x] Run typecheck, lint, Remote and database gates serially. Check the full diff with the harness and prepare the draft for the requested base.

## Verification
- Typecheck and lint passed. The package suite passed 1,119 of 1,226 tests with zero failures. It skipped 41 copy cases, 61 database cases and five cases requiring rendered manifests. The dedicated two-server copy suite passed 41/41 and the PostgreSQL suite passed 67/67. Neither skipped any cases. The migration Job script ran twice against the same database.
- Used local pinned images and `nice -n 19 make -f packages/remote/Makefile typecheck-remote lint-remote test-remote test-remote-db` with `ENV=test-remote-dboutage` last. The `REMOTE_SUITE` override keeps the same test glob and sets `--test-concurrency=1`. Both database suites already use one worker.
- The harness passed C1 and C2. Independent peer review is outstanding because the h2a connection is unavailable. No production changes or merge.

---

# Feature: Remote recovery after an owner stop (`fix/remote-reopen-after-stop`)

## Objective
- [x] Keep a pending recovery valid across unchanged heartbeats until its own deadline.

## Scope / Guardrails
- [x] One branch, `ENV=test-remote-reopen`, local pinned images only. Preserve the latches, audit policy and approval for production.

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `packages/remote/src/main.ts`, `packages/remote/tests/main-startup.test.ts`
- **Forbidden Paths**: `packages/remote/src/ui/**`, `.github/**`, `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`
- **Conditional Paths**: none

## Plan / Todo
- [x] **Lot 1 — Reproduce with the server heartbeat and an injected clock**
  - [x] Cover 4, 10 and 60 seconds, another restriction and expiry in `main-startup.test.ts`. All seven new cases failed before the fix.
- [x] **Lot 2 — Invalidate on a newly discovered restriction**
  - [x] Check the page's kill reason. The page receives the current latches, and the workstation receives `owner-kill`.
  - [x] Typecheck and lint passed. Remote passed 980 tests with 97 skipped. All 97 passed in the dedicated suites (41 copy, 57 database and 122 manifest tests passed).
  - [x] A separate PostgreSQL 17 replay passed all seven cases with the test identity provider and the real control, proof and audit stores.

## Feedback Loop
- [x] The owner authorized a draft PR. Production needs owner approval.

---

# Feature: Remote screen — conversation first, terminal second (`feat/remote-screen-ds-lot1`)

## Objective
- [ ] The Remote page opens a session on its conversation, without waiting for the terminal: a list with one human name for each session, a reading that stays in place while text arrives, a field that is always open and sends in one gesture, and the terminal one tap away.

## Scope / Guardrails
- [x] Transfer `TRANSFER-REMOTE-PAGES-2312`, column « ds: screen » of lots 1, 3 and 4; owner requirements R1, R4, R5 and R6. Base form: the Opus proposal of ds, enriched by Astra (`DS-CHOICE-REMOTE-2312`).
- [x] Started from `origin/main` at `fab25f9dcd`, moved to `e2b5bfb286` before the first commit, because the merged #1342 rewrote the same terminal files.
- [x] Not changed: the server, the workstation, who may see or control a session, the step-up proof, the CSP, the locks of the dependencies.
- [x] The ds extensions are not published: the page is written against their contract, `packages/remote/src/ui/ds/contract.ts`, and draws the list and the thread itself until then (`src/ui/ds/elements.ts`), a temporary debt.
- [x] Order of the owner: one container at a time, no image build, no new dependency. Every run is capped at 3 GB of memory.
- [x] Commits of at most 150 changed lines; no attribution trailer; nothing pushed and nothing merged from this session.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/**`
  - `packages/remote/equivalence.json`
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `apps/**`, `packages/cluster-mesh/**` and the server side of `packages/remote/src`.
- **Conditional Paths**: `packages/remote/package.json` and its lock, for the ds elements bump (`BRRS-EX1`); `packages/remote/Makefile`, for the memory limit of its containers (`BRRS-EX2`); `apps/joint/tests/image/fixtures/terminal.ts`, for the sessions it gives to the workstation of the browser gate (`BRRS-EX3`).
- **Exception process**: `BRRS-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [x] `BRRS-FL1` — `attention`: the ds release that carries the « ask » lines is not published. The page no longer waits for it: no bump and no lock change in this branch; the swap is one file, `src/ui/ds/elements.ts`.
- [ ] `BRRS-FL2` — `attention`: five server contracts are written on the page side and are not served yet: the conversation without a terminal view, the history page, the stop of a turn, the summary of a session in the list, the name of the workstation (`workstationName` on `cat.snapshot.end`).
- [x] `BRRS-FL3` — `clarification`: `fix/remote-followups` (`fad844e739`) is taken over here line by line; that branch closes without a merge.
- [x] `BRRS-FL4` — `clarification`: the CI does not recognize `packages/remote/build.mjs` as an area and then asks for every suite. The file stays the one of the base, out of the allowed paths; the temporary rules of the two elements end `src/ui/chat/code.css`.

- [x] `BRRS-EX2` — `decision`: the sentropic conductor accepted `--memory 3g --memory-swap 3g` in `packages/remote/Makefile`. Rationale: a failed assertion printed a whole page and took the memory of the machine. Impact: each container of `REMOTE_CONTAINER` ends at 3 GB, without swap; no image, command or test changes. Rollback: remove `REMOTE_MEMORY` and its two options.
- [x] `BRRS-EX3` — `decision`: the sentropic conductor, who owns the file, agreed to one line in `apps/joint/tests/image/fixtures/terminal.ts`. Rationale: `dialWorkstation` now calls `sessions` and reads the workspace of each one, and the joint test still gave a fixed list, so its page never received a session (`validate-joint` red). Impact: the joint test shares the same row as before, in `ws-gate`; no image, command or assertion changes. Rollback: give the list back, together with `sessions` in `packages/remote/tests/browser-gate/workstation.ts`.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one screen, one test cycle; one agent at a time by order of the owner.

## UAT Management (in orchestration context)
- The owner recognises his sessions by name on his phone, opens one, reads while it answers, sends in one gesture, stops the turn, finds his draft again, and looks at the terminal in one tap.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the transfer, the Astra design, the conversation contract and the ds components.
  - [x] Take over `fix/remote-followups`: the texts of an unconfirmed stop and of a recovery that a lock interrupts, the captures at three widths and in two themes.
- [ ] **Lot 1 — Header and list**
  - [x] One compact row: brand, services, then on the right safety, language and identity. The language of the browser by default.
  - [x] One human name for each session, a state only when it helps, the requests first, never an identifier.
- [ ] **Lot 3 — Conversation first**
  - [x] The conversation opens at once and stays in place while text arrives; the older turns load on demand.
  - [x] On a conflict the page freezes, reads again and restores the place by its stable identifier.
  - [x] A tool that gives no conversation is named, with the terminal as the way out.
- [ ] **Lot 3b — Corrections of the review**
  - [x] B0: the built page draws the list and the thread without the ds release.
  - [x] B1: the opened session runs on the conversation that survives the cuts, proved on the real page and the real broker.
  - [x] M1: the heading of the terminal carries the human title, never an identifier.
  - [x] M2: an empty list always says why and what to do next.
  - [x] M3: the browser gate waits for the human title and captures the conversation; the published theme has light colours only.
  - [x] R2-M1: a closed conversation is watched by nothing any more, and one put back in the page finds its place again.
  - [x] The name that a person chose for the workstation shows next to the title of the list, whole or not at all, only once it comes; among several workstations each row carries its own. No identifier stands in for it, and one workstation is not a group. The commands to type show whole on a phone.
  - [x] CI: the browser gate follows the new list, the language menu and the open field; with two workspaces it proves that the name kept by the identity service reaches the right row.
  - [x] CI: the older turns load by themselves when the first turn is on screen, also when the whole conversation fits there and nothing can scroll; what does not come without a gesture stays on offer.
- [ ] **Lot 4 — Field always open**
  - [x] One tap on « Send » in the terminal submits: the text goes first, its return alone once the workstation wrote it; a text that did not arrive stays in the field.
  - [x] A refusal of control is final: the passkey step and its window close at once, and the person can ask again.
  - [x] The field of the terminal is always open, and one tap takes control and sends; a refusal, a cut or a change of mind sends nothing, then or later.
  - [x] The same gesture in the conversation, through the terminal; nothing leaves while the session waits for an answer of the person.
  - [x] A square takes the place of the arrow while the agent works: one tap stops the answer, the draft stays, and a stop without effect says so.
  - [x] A text that was not sent waits in its session: opening another one, or going back to the list, loses none. The memory of the page alone holds it, and it leaves with its share or its account.
  - [x] The whole gesture proved with a real Claude session, on the shipped page, with a mouse and with a finger: 18 texts of 1 to 13 lines answered after one tap, 2 stops. A stopped question stays in the conversation, and the input area of Claude stays empty.
  - [x] The page says that the person has control only while a key would arrive. After a doubt, « I checked, resume » opens the typing again in one tap, without a new request; after a cut, the reason stays on return next to « Take control again ».
  - [x] Each of the 13 reasons of the site has its own sentence and its way out: try again, reconnect, reload, ask for control again or go back to the list. A reason that the page does not know has one too. The bar says it above the conversation and the terminal, once.
  - [x] Who reads above the last line of the terminal keeps the place, is told when something comes there, and goes back in one tap; a text that leaves leads back to the end, in the terminal and in the conversation. The keyboard then stays in the field.
- [ ] **Lot 5 — Terminal as the second view**
  - [x] A cut says what happens from its first second, for how long, and that the typing is closed; the last content stays. The page tells its own lost link from the one of the workstation.
  - [x] Nothing dark is on the page before something is written in the terminal; a session that does not open leaves no empty frame.
- [x] **Lot 5b — Usable after a real conversation** (trial of 23 December on a phone, one browser test at 412 px for each defect)
  - [x] The doubt about the session goes away as soon as something proves that it works.
  - [x] The way back to the end has its own place under the thread: no line to open is ever behind it.
  - [x] A change shows its old and new lines, a written file its lines, every request the whole path of its file; never the JSON.
  - [x] Older messages are on offer only once the site says that there are some; what does not come is said, and what cannot be read here is said once.
  - [x] A session without a message yet says that its conversation opens with the first one, and asks to check nothing.
  - [x] The terminal draws the rows and the columns of the workstation from its first opening on, at 412 and at 1440 px. A finger, a wheel and the keyboard move it both ways, and the lines that a person reads there keep their place.
- [x] **Lot 5c — Findings of the review of lot 5b** (one test seen failing first for each)
  - [x] Older messages that did not come are still said after a cut, with the way to ask for them again.
  - [x] A late answer to an old question about the session neither hides a newer doubt nor brings one back.
  - [x] Only a conversation that begins with its first question has nothing before it: one that is shared late says that what came before cannot be read.
  - [x] An answer that the page cannot read does not condemn the older messages: they can be asked for again.
  - [x] A request of any size, depth or shape is drawn at once: its start stays, a cut number is not shown as a whole one, and the end of a request whose start is missing is not shown.
  - [x] What a person reads of a request keeps its place while the rest of it comes; only the request of an open call is read.
  - [x] What the page says of the messages before has its place from the first drawing on: no line moves under a finger when it comes.
- [x] **Lot 5d — Findings of the review of the terminal** (one test seen failing first for each)
  - [x] Who follows the terminal stays at its last line when the oldest ones leave; who reads above finds their line and their column again after any change of the lines, of the size, of the program or of the view.
  - [x] Past the last line of the terminal, the first pull of a finger moves the page on to the field.
  - [x] The page draws no size of the workstation that it cannot use, and says so until it gets a good one.
  - [x] Proved in a real browser at 412 px: a cut, a part of the output that is lost, a second session of another size, the keyboard of the phone.
- [x] **Lot 5e — The request that waits for the person** (four browser tests at 412 px, one test seen failing first for each rule)
  - [x] The conversation says what the agent waits for, a permission, an answer or a plan, with its reason and the whole of what it asks; without the detail it says where to find it.
  - [x] One tap leads to the terminal with control asked for: the question and its keys are both in sight, also on a short screen and for a person who was reading above.
  - [x] The terminal is at its last line as soon as it is shown, also when the browser says nothing of its new size because a window opens in the same tap.
  - [x] A request of 3,000 characters stays whole on a phone, from its title to its button, and a finger reads it to its end.
  - [x] Once it is answered, nothing stays in its place; while the link is cut the page shows no request and counts none, since nobody knows whether it still waits.
- [x] **Lot 5f — Findings of the review of the request** (one test seen failing first for each)
  - [x] Who comes to answer while the keys are closed reads next to them what closes them and which button opens them: a last input in doubt, a control that is not there, a terminal that is away. Nothing forces the doubt.
  - [x] A text or a stop that still waits for control gives way to who comes to answer: it never answers in their place.
  - [x] Proved by touch in a real browser of 412 x 740 px: the reason, the question and the button are in sight together, then one tap opens the keys.
  - [x] A request writes out the control, format and bidirectional characters that an eye does not see; line breaks and tabs stay, and the name of a tool is bounded.
  - [x] A request without its tool, its reason or its content is read as unknown: its detail is in the terminal.
  - [x] A request of a session that was closed acts on no other one.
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
