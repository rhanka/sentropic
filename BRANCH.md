# Feature: Remote server — the page shows what the new workstation says (`feat/remote-history-notices`)

## Objective
- [ ] The site serves three things that the conversation program of the workstation already sends: older messages can be read (need 2), a new size of the terminal reaches the page (need 4, the relay), and the list says that a session waits for an answer (need 5).

## Scope / Guardrails
- [x] Spec: `.tmp/rv/remote-journey/SERVER-NEEDS.md` of 24 December 2026, sections "Start here", 2, 4 (relay only), 5, "Against #1343" and "What the lab replays"; the wire of the records is `CM-RECORDS.md`.
- [x] Started from `origin/main` at `24df3b2542`.
- [x] Not in this branch: need 1 and the size limit of need 4 (pull request 1, "The terminal stays open"), need 3 (`REMOTE_LINK_QUERY`), need 5b (the answer in one gesture), the page, the workstation, and the control and acquire paths of `broker/broker.ts` that #1343 rewrites.
- [x] The unreviewed draft `server-patches/2-workstation-says.patch` is the starting point; each lot says what changed from it.
- [x] Nothing changes with a workstation that does not send these records: each one is an `x-` extension that today's workstations never send.
- [x] Make-only: `make -f packages/remote/Makefile <target> ENV=test-remote-history-notices`; no port bound, no image build.
- [x] Commits of at most about 150 changed lines; no attribution trailer; nothing merged from this session.
- [x] Review of 24 December (`REVIEW-1348.md`, Astra, NOT-OK at `9021a88721`): every B, M and m finding is fixed in Lot 5, each with a test red before its fix. `origin/main` at `5b779d0ffe` (#1347) is merged with a merge commit; only `BRANCH.md` conflicted.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/**`, except `packages/remote/src/ui/**`
- **Forbidden Paths**: every other path, including `packages/remote/src/ui/**`, the root `Makefile`, `docker-compose*.yml`, `.github/**` and `packages/cluster-mesh/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRHN-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [ ] `BRHN-FL1` — `attention`: older messages also need the workstation fix `655c4ad1e2` (`fix/cluster-mesh-late-channel-record`); without it, a request that crosses the end of a terminal cuts the link of every session. The review found it neither in the conversation workstation at `0757243453` nor in `origin/main` at `5b779d0ffe`: required before the history-capable workstation ships.
- [ ] `BRHN-FL2` — `attention`: no page reads `x-term-size` yet (main at `6474072ab2`, with #1346). The page ignores unknown frames, so the relay can go first; the walk `view.mjs resize` shows the new grid only once ds reads this frame under this name.
- [x] `BRHN-FL3` — `decision`, rejected (review M3, owner brief of 24 December): a failed list clears what the workstation said (`link.notices = undefined` in `#invalidateCatalogue`), as spec §5 says, and a notice planned by the retired object changes nothing. Reason: the workstation sends its name once per `watch.start` and does not send an unchanged summary again (`remote-agent/trunk-client.ts:2015-2037`, `conversation/summary.ts:75-80`); that proves nothing about the text said before the failure, so keeping it could show a stale "waiting", last line or name. `tests/workstation-notices.test.ts` now requires a fresh notice after the failure.
  - **Open, for sentropic (workstation side, `packages/cluster-mesh`, not changed here):** after a list failure the workstation does not say its name or an unchanged summary again, so the page shows neither until a session changes. Fix on the workstation: say the name and every current summary again once its list is whole again, for example by restarting its catalogue watch once on recovery, outside the error loop.
- [x] `BRHN-FL4` — `attention`, rejected (review M4) and resolved: the older turns belong to the view, one per mapping (`ChatViews.openOlder`), not to the feed. A new feed on the same mapping, for example after a failed list, reads on from the pages and the place its view kept; the frames of a mapping go to its view whatever the state of its watch, so an answer in flight is kept too. A new mapping starts from `before: null`. At most 16 views keep older turns (those without a feed go first), and the turns of a view that no mapping names go at the next sweep.
- [ ] `BRHN-FL5` — `attention`, outside the history paths, on main already: a second conversation watch on the same mapping (after a failed list) does not work with the conversation workstation. It takes a second `x-sx-watch` on an open channel as credit (`conversation/index.ts:86-95`), its ledger refuses a reset to zero (`conversation/journal.ts:127-134`), and the new `ChatWatch` without a checkpoint waits for a snapshot and drops the link on a first delta (`src/broker/chat-watch.ts`, `credit.seq === 0 && producer === null`). The history no longer blocks this case (FL4); the live feed still does. Owner: the live conversation path of main, or the workstation (a new snapshot for a second watch); options: require a fresh mapping before restarting a retired watch, or answer a second watch with a snapshot.
- [ ] `BRHN-FL6` — `attention`, for the merge of #1343 (`c8c913608c`): `git merge-tree` with this branch conflicts on `BRANCH.md` only. #1343 replaces the checked list without a new check (`#withholdWithdrawn`): the conversation and the summaries keep reading it because the list each check came from is kept per node. #1343 lists a quiet link offline (`link.quiet`) while its watch and notices stay: the end of that offline list still carries the name the same watch said; decide at merge whether a quiet workstation keeps its name.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: three small server changes on the same files, one test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 1 — The size of the terminal reaches the page (§4, relay)**
  - [x] `x-term-size` of an open terminal, of its session and incarnation, with two integers from 1 to 65,535, updates the size and goes to the page in order with the output: no credit, never a `term.resize`. Anything else is ignored and cuts nothing.
  - [x] Only on the current mapping of its own terminal, and only while the page may still observe it (`#observing`: the checks of the conversation without its view). A size on another channel, during a gap, after a failed list or a changed share is not relayed (review M8, M9).
  - [x] Tests: `tests/workstation-size-relay.test.ts`, 6: 3 red on main (3 of 3), 2 red before the fixes of the review, 1 for a gap. Pull request 1 owns `tests/workstation-size.test.ts`; a separate file keeps the two pull requests apart.
  - [x] From the draft: the size is checked inline, since pull request 1 declares `isTerminalSize`; both can share it once merged.
- [x] **Lot 2 — Older messages can be read (§2)**
  - [x] `GET /api/v1/chat/sessions/:sid/history[?before=<16 hex>]`, after the checks of the two other actions; `authorized()` again after the wait.
  - [x] `chat/history.ts`: one object per view and so per mapping (FL4), one request at a time, the pages kept and served again, every record checked, only `started` and `user_message` among the statuses. Each page is paid for before it is kept, an empty one too: 1 MiB and 256 pages per view, then `404 limit` (review B2). Four calls at most wait for one place, a call that stops leaves at once, the request goes again after 8 s of silence: a fifth call is told `503 busy` (M6). The same frame twice changes nothing; a restart without a new request, another frame in the place of one, or a next place already read end the page with `502 invalid-reply` (M7).
  - [x] Read only on a share that may still be read: its exact row operable, neither excluded nor revoked, unchanged in the current list while workspaces are checked (B3, B4), with a share revision of 22 base64url characters (`403 forbidden`, m4), and after the boundary of the opening snapshot (`409 not-live`, m2). A share that ends stops the live conversation too.
  - [x] Another conversation (a new producer) clears what was read at once, and after the wait the GET checks again its feed, producer and live state: `409 replaced` (M5). A terminal that moved or lost its workstation, for an owner who keeps every right, is told `409 replaced` instead of 403 (m5).
  - [x] `x-sx-history` only while the watch is live; `x-sx-page` back through the mapping to its view. No credit, no journal, no live cursor, no log.
  - [x] Tests: `tests/chat/older.test.ts`, 27: 11 red on main (11 of 11, one of them replaced for B2); 13 red before the fixes of the review; 2 guards (a fresh mapping, a gap of the same producer); 2 for the binding of the view and a silent workstation. `tests/chat/routes.test.ts`: one more, red (m3).
  - [x] From the draft: the session of a page is checked with its channel on the current mapping (`#fromTerminal`, which replaced `ChatWatch.page()`); an event has exactly `turnId`, `kind` and `data`; every frame of a page says the same `partial`; the pages stay with the view while a mapping names it (FL4).
- [x] **Lot 3 — The list says that a session waits (§5)**
  - [x] The trunk adapter lets `x-sx-summary` and `x-workstation-name` of channel 0 through on a live link, and nothing else. The four extensions keep the length they came in, and go to the broker only within 8,192 bytes, in strict UTF-8, 8 levels deep and with finite numbers; another one is ignored, a page that names its request is told malformed (`502 invalid-reply` for its view), and none ends the link or escapes the adapter. A record without canonical form closes its link instead of throwing (review B1).
  - [x] `broker/notices.ts`: summaries by session, 512 at most, shown on a row of the same share only, and only while that share may still be read (B3, B4); a share revision of 22 base64url characters (m4); the name rules of `CM-RECORDS.md`. Cleared with the watch, the link and a failed list (`BRHN-FL3` rejected); a summary leaves with its row, and with a list that revokes, excludes or closes its share.
  - [x] The list goes out once a second at most. It fits the 32 parts the page reads: the summaries are packed with the largest envelope of a part, waiting sessions first, and those that would need more stay out, never a row (M1). Each record is shaped as it goes, then measured and paid for once: a waiting list drops a summary that may not be read any more and never takes the name of the next link (M2), and the name and the offline marker are paid within the room of the page (m1).
  - [x] Tests: `tests/workstation-notices.test.ts`, 17: 8 red on main; 7 red before the fixes of the review (6 new, and the FL3 one changed); 1 guard for a row without share revision; the 7 KiB row test now checks the exact budget both ways. `tests/trunk-v1.test.ts`: 3, 1 red on main and 2 red before the fixes of the review.
  - [x] From the draft: the branch of the broker is the first one of `#fromTrunk` and takes channel 0 only, away from the lines of #1343; `sid` has at most 64 printable ASCII characters and `shareRevision` 22 base64url ones (m4); a summary refuses a hidden sign and a blank name, as the workstation never sends them; `beside()` is kept until the next change.
- [ ] **Lot 4 — Gate**
  - [x] `make -f packages/remote/Makefile typecheck-remote` and `test-remote` at the head of Lot 5: 1040 tests, 943 pass, 0 fail, 97 skipped (databases and renders). Before the review (`9021a88721`, main at `24df3b2542`): 987 tests, 890 pass, 0 fail, 97 skipped.
  - [ ] `make -f packages/remote/Makefile test-remote-db` after the review: not run. Its pinned image `postgres:17-alpine@sha256:f9cf3e1f…` is no longer on the machine and the session may not pull an image. This branch changes no migration, SQL, job or deploy file. Before the review: `test-remote-copy` 41 of 41 and `test-remote-db` 57 of 57, the pinned totals.
  - [ ] Lab replay, after merge of the image: see "What the lab replays" in the spec.
  - [x] Merges: with #1343 (`9d80e9345b`), only `BRANCH.md` and `equivalence.json` conflict, as main and #1343 already do; with draft patch 1 on main, none; with main at `6474072ab2`, only `BRANCH.md`. After the review: `origin/main` at `5b779d0ffe` merged (merge commit, `BRANCH.md` resolved); with #1343 at `c8c913608c`, only `BRANCH.md` (FL6).
- [x] **Lot 5 — The review of 24 December (`REVIEW-1348.md`, NOT-OK)**
  - [x] Each finding, its fix and its test (red before, green after); `older` is `tests/chat/older.test.ts`, `notices` `tests/workstation-notices.test.ts`, `size` `tests/workstation-size-relay.test.ts`.
    - B1 extensions judged as they came, nothing escapes the adapter — `2577942585` — `tests/trunk-v1.test.ts` "an extension that breaks its limits ends nothing", "a record that has no canonical form closes its link".
    - B2 each page paid before it is kept — `3550c482e1` — older "one view keeps 1 MiB…", "an empty page is paid for too…".
    - B3 a share that left or changed during a workspace check — `832a94939c`, `9a5aa2b7aa`, `ef645bf216` — older and notices "…while its workspaces are checked…".
    - B4 a revoked or excluded share — `832a94939c`, `9a5aa2b7aa` — older "a share that its workstation revokes or excludes…", notices "a share revoked, excluded or closed…".
    - M1 32 parts — `78a871576f` — notices "512 rows with long summaries…".
    - M2 a waiting list — `a35caeb1bb` — notices "a list that waits for room…".
    - M3 FL3 rejected — `666fbd200e` — notices "…with a list that fails until the workstation says it again".
    - M4 FL4 rejected — `279d29d459` — older "a new feed on the same terminal reads on…", "a terminal opened again…".
    - M5 a producer change — `d63b85bc1f` — older "a page of a conversation that another one replaced…", "a gap of the same conversation…".
    - M6 waiting calls — `0bab69ebcd` — older "four calls at most wait for one place…".
    - M7 frames and places — `c7d0901826` — older "a frame given twice…", "without a new request…", "a place that was read…".
    - M8 another channel — `dbceffcba8` — size "a size, a page or a notice on a channel that is not its own…".
    - M9 size to an observer — `dbceffcba8` — size "a size goes only to a page that may still observe the terminal".
    - m1 name paid within the room — `a35caeb1bb` — notices "the name of the workstation is paid for…".
    - m2 opening snapshot — `832a94939c` — older "older turns are asked only once the opening snapshot is read".
    - m3 route fixtures — `6217576b9d` — `tests/chat/routes.test.ts` "an authorized history GET is answered, never a 500", and the real broker test.
    - m4 share revision shape — `832a94939c`, `9a5aa2b7aa` — older "older turns need a share revision…", notices "only a share revision of the shape…".
    - m5 moved terminal — `d63b85bc1f` — older "a terminal that loses its workstation during the wait…".
  - [x] Coverage asked by the review: another signed-in site session, user, tenant or mesh, awaited and kept; a silent workstation; a size during a gap — `1ab5a77439`.
  - [x] New refusals of `GET /history`: `503 busy` (retryable for the page) and `403 forbidden`. Pinned digests updated in `equivalence.json`: `src/broker/catalogue.ts`, `tests/fixtures/broker/scenario.ts`, `tests/step-up-and-authorizer.test.ts`.
