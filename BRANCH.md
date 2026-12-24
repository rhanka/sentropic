# Fix: Take control back from a page that is gone (`fix/remote-retake-control`)

## Objective
- [ ] A page closes while it holds control. The same person opens Remote again and takes control at once, instead of reading "another connection has control" with no way out.

## Rule
- An acquire that meets a lease on the same terminal takes it over at once when all hold: the page of the holder is gone (its browser has no socket and the lease is in grace), and the holder is the same user, in the same tenant and mesh, as the requester.
- The acquire passes every check it passes today (base, opt-in, session, grant or passkey, audit, deadlines): none removed, none added. The takeover happens only when the acquire is authorized, never at a mere request: a refused or abandoned request leaves the old lease as it is.
- Order, close then acquire: the broker forgets the old epoch, closes the old channel (and the one a resume left behind), and sends the new acquire in the same turn, on the same ordered link. The workstation ends the old lease as it reads the close, before it reads the acquire, and grants only a terminal without a controller: there are never two. Nothing waits. A native host that still holds the old lease answers `refused-held`; nothing asks again by itself. No input of the old epoch is replayed or moved. The old page, if it comes back, is told that it lost control and does not get it back by itself.
- One acquire at a time on a terminal, until the workstation answers it: an answer names no request. Without an answer in 30 s, that request alone ends with `refused-held`; the link and its other sessions stay, and a late grant is given back. A page that leaves before the answer closes its channel, and the workstation decides for the next request.
- A record of control is read only where it can be the answer: a refusal while an acquire is asked, with no epoch or the current one; a loss with the epoch it ends; a generation and incarnation, when named, the ones of the channel. A record that ends a channel names its session, also on a channel the site has retired; a record on a channel that the site no longer knows names nothing.
- When the workstation retires channels, a lease or a session, no frame goes back to them at once: a channel that may still be allocated there is closed 5 s later, unless the workstation closes it first. A session it withdraws on any channel, also after its last page has left, or that leaves its list, leaves every page, and every grant goes, once. It is not shared again until the list names it again.
- The workstation refuses one operation with `err not-controller` and keeps its channel: the control ends there, the terminal stays. A failed check or write while a request waits answers that page, and asks nothing of the workstation. A request is refused at once while the workstation is away, or while a page that comes back waits for its answer; a request already asked ends when the workstation goes away. A stop, a resize or an input acts only under the lease it was asked under.
- Nothing changes between two open pages, for another user, or when the workstation link is cut while the pages are open.
- One audit event names the takeover: `control-taken-over`.

## Scope / Guardrails
- [x] From `origin/main` at `e2b5bfb286`; isolated worktree `tmp/remote-retake-control`.
- [x] Make-only; `ENV=test-remote-retake` last; no port used. Heavy gates run in the CI.
- [x] Server only. Not changed: the pages (`packages/remote/src/ui`), the workstation (`packages/cluster-mesh`), the routes, the database, how long a control, a grace or a proof lasts.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.github/**`, `apps/**` and `packages/cluster-mesh/**`; and `packages/remote/src/ui/**`.
- **Conditional Paths**: `spec/SPEC_EVOL_REMOTE_FASTLANE.md`, under `BR1343-EX1` only.
- **Exception process**: `BR1343-EXn`, reported to the conductor with rationale, impact and rollback before use.
  - `BR1343-EX1`, asked by the conductor on 23 December 2026, who reports the agreement of sentropic: sections 5.4 and 7.5 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` stop stating the opposite of the rule. Reason: the specification has to describe the takeover before it is merged. Impact: none on the program. Rollback: revert the commit.

## Feedback Loop
- [ ] `BRTC-FL1` — `attention`: the phone-size trial measured 60.9 s before a reloaded page could take control. The grace of the server is 30 s. The rest is in the page: after `refused-held` it keeps its passkey step open and its button grey for up to 60 s (`packages/remote/src/ui/step-up/port.ts`). Nothing is sent to a refused page when control becomes free, so it has to ask again. Both belong to the pages, outside this branch.
- [x] `BRTC-FL2` — `attention`: the workstation answers a refused or ended control with the channel and the session only, without the generation and incarnation of the terminal. The broker ignored those answers; it now reads them, as cluster-mesh 0.48.3 writes them (`tests/control-workstation.test.ts`). The records themselves belong to `packages/cluster-mesh`.
- [x] `BRTC-FL3` — `attention`: if the workstation link is also cut after the page is gone, the workstation keeps its own lease for 30 s after the cut and no channel is left to release it on: the request stays `refused-held` until then. Once both graces are over, one press takes control, against cluster-mesh as it runs (`tests/control-workstation.test.ts`).
- [ ] `BRTC-FL4` — `attention`: the broker sends no ping to the pages. A page that disappears without closing its connection still counts as open, and the takeover does not apply to it. Open, owner ds (the page answers the ping), in a lot of its own on the server.
- [x] `BRTC-FL5` — `attention`: `spec/SPEC_EVOL_REMOTE_FASTLANE.md` stated the former rule in sections 5.4 and 7.5. Amended under `BR1343-EX1`.
- [ ] `BRTC-FL6` — `attention`: section 5.4, point (2), of the specification still describes a release and a wait of 30 s before the new acquire. The branch now closes then acquires. The text is outside this scope: the conductor decides.
- [x] `BRTC-FL7` — `attention`: `term.closed { reason: opt-out }` on an open channel released and closed at once, and its page read a plain exit before the one with the cause. It now ends the channel and the lease without a frame back, with one exit that keeps the cause. `tests/r3-acceptance.test.ts` (SAT-19, pinned) checks that; its digest is updated.
- [ ] `BRTC-FL8` — `attention`: a frame the site sends while the workstation retires the same channel still crosses it, and the workstation cuts the link for a channel it no longer has. The site part is done: a session that leaves the list closes its channels 5 s later, unless the workstation did, tested in both orders with another terminal open. Open, owner sentropic: a close that ignores a retired channel, in `packages/cluster-mesh`.
- [ ] `BRTC-FL9` — `attention`: the page part is outside this scope: `taken-back` must not end the terminal (`ui/terminal/view.ts:896-902`), and the offline marker sent when the workstation leaves a question unanswered is the one of a cut link. Open, owner ds.
- [ ] `BRTC-FL10` — `attention`: a request that the workstation never answers ends for its page after 30 s, but the terminal takes no other request until an answer or a cut, as the rule wants, with no bound. Another terminal keeps its control and its input meanwhile (`tests/control-records.test.ts`). A bounded way out needs a fresh channel on an explicit press. Open, owner sentropic.
- [ ] `BRTC-FL11` — `attention`: after a late pong, the site closes the link; if that close is lost, the workstation redials only 47 s after its last pong, past the grace of 30 s, and the page has lost its lease by then. Both closes are tested against cluster-mesh as it runs, with its redial and the input after (`tests/control-workstation.test.ts`); the replay is not. The redial is in `packages/cluster-mesh` (`trunk-client.ts`). Open, owner sentropic.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one test cycle.

## UAT Management (in orchestration context)
- The owner takes control on his phone, closes the page, opens Remote again and takes control.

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
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile lint-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote SCOPE="<files>" ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote ENV=test-remote-retake`: 1217 tests, 1120 pass, 97 skipped (databases and renders), 0 fail.
    - [x] `make -f packages/remote/Makefile test-remote-db ENV=test-remote-retake`: 41 of 41, then 57 of 57.
    - [ ] The unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — Review and acceptance**
  - [ ] Security review by another model family.
  - [ ] Phone screen in preprod, real workstation: take control, close the page, open it again, take control.
