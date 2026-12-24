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

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/**`, except `packages/remote/src/ui/**`
- **Forbidden Paths**: every other path, including `packages/remote/src/ui/**`, the root `Makefile`, `docker-compose*.yml`, `.github/**` and `packages/cluster-mesh/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRHN-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [ ] `BRHN-FL1` — `attention`: older messages also need the workstation fix `655c4ad1e2` (`fix/cluster-mesh-late-channel-record`); without it, a request that crosses the end of a terminal cuts the link of every session.
- [ ] `BRHN-FL2` — `attention`: no page reads `x-term-size` yet (main at `6474072ab2`, with #1346). The page ignores unknown frames, so the relay can go first; the walk `view.mjs resize` shows the new grid only once ds reads this frame under this name.
- [ ] `BRHN-FL3` — `decision`: the spec clears what the workstation said when its list fails (`#invalidateCatalogue`). This branch keeps it there: the workstation sends its name once per `watch.start`, and its `SummaryPublisher` lives for one watch and does not send an unchanged summary again, so clearing would lose "waiting" until the session changes. One line puts it back (`link.notices = undefined` beside `link.catalogueReady = false`); the last test of `tests/workstation-notices.test.ts` says which one holds.
- [ ] `BRHN-FL4` — `attention`: the older pages live with the feed, as the spec says, while the workstation keeps one `History` per terminal channel (`conversation/stream.ts:67`, a new one at each `attach()` only). A new watch on the same mapping, for example after a failed list, asks again from the first page and the workstation, which waits for its own place, does not answer: 504 until the terminal is opened again. A resume after a cut opens a new mapping, so the walks of the spec do not meet it. Keeping the pages per view (one view per mapping) would follow the workstation.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: three small server changes on the same files, one test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 1 — The size of the terminal reaches the page (§4, relay)**
  - [x] `x-term-size` of an open terminal, of its session and incarnation, with two integers from 1 to 65,535, updates the size and goes to the page in order with the output: no credit, never a `term.resize`. Anything else is ignored and cuts nothing.
  - [x] Tests: `tests/workstation-size-relay.test.ts`, 3, red on main (3 of 3). Pull request 1 owns `tests/workstation-size.test.ts`; a separate file keeps the two pull requests apart.
  - [x] From the draft: the size is checked inline, since pull request 1 declares `isTerminalSize`; both can share it once merged.
- [x] **Lot 2 — Older messages can be read (§2)**
  - [x] `GET /api/v1/chat/sessions/:sid/history[?before=<16 hex>]`, after the checks of the two other actions; `authorized()` again after the wait.
  - [x] `chat/history.ts`: one object per feed, one request at a time, the pages kept and served again, bounds per page and per view, every record checked, only `started` and `user_message` among the statuses.
  - [x] `x-sx-history` only while the watch is live; `x-sx-page` back through the watch. No credit, no journal, no live cursor, no log.
  - [x] Tests: `tests/chat/older.test.ts`, 11, red on main (11 of 11).
  - [x] From the draft: the session of a page is checked in `ChatWatch.page()` with its channel; an event has exactly `turnId`, `kind` and `data`; every frame of a page says the same `partial`; the pages go with the feed when it closes.
- [x] **Lot 3 — The list says that a session waits (§5)**
  - [x] The trunk adapter lets `x-sx-summary` and `x-workstation-name` of channel 0 through on a live link, and nothing else.
  - [x] `broker/notices.ts`: summaries by session, 512 at most, shown on a row of the same share only; the name rules of `CM-RECORDS.md`. Cleared with the watch and the link; a summary leaves with its row; kept when the list fails (`BRHN-FL3`).
  - [x] The list goes out once a second at most; a row that a summary would take above 7 KiB goes without it.
  - [x] Tests: `tests/workstation-notices.test.ts`, 10, of which 8 red on main, and one more in `tests/trunk-v1.test.ts`, red.
  - [x] From the draft: the branch of the broker is the first one of `#fromTrunk` and takes channel 0 only, away from the lines of #1343; `sid` and `shareRevision` have at most 64 printable ASCII characters; a summary refuses a hidden sign and a blank name, as the workstation never sends them; `beside()` is kept until the next change.
- [ ] **Lot 4 — Gate**
  - [x] `make -f packages/remote/Makefile typecheck-remote` and `test-remote`: 987 tests, 890 pass, 0 fail, 97 skipped (databases and renders). Main at `24df3b2542`: 962 tests, 865 pass, 0 fail, 97 skipped; the 25 more are the tests of this branch.
  - [x] `make -f packages/remote/Makefile test-remote-db`: `test-remote-copy` 41 of 41 and `test-remote-db` 57 of 57, the pinned totals.
  - [ ] Lab replay, after merge of the image: see "What the lab replays" in the spec.
  - [x] Merges: with #1343 (`9d80e9345b`), only `BRANCH.md` and `equivalence.json` conflict, as main and #1343 already do; with draft patch 1 on main, none; with main at `6474072ab2`, only `BRANCH.md`.
