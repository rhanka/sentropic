# Fix: Take control back from a page that is gone (`fix/remote-retake-control`)

## Objective
- [ ] A page closes while it holds control. The same person opens Remote again and takes control at once, instead of reading "another connection has control" with no way out.

## Rule
- An acquire that meets a lease on the same terminal takes it over at once when all hold: the page of the holder is gone (its browser has no socket and the lease is in grace), and the holder is the same user, in the same tenant and mesh, as the requester.
- The acquire passes every check it passes today (base, opt-in, session, grant or passkey, audit, deadlines): none removed, none added. The takeover happens only when the acquire is authorized, never at a mere request: a refused or abandoned request leaves the old lease as it is.
- Order, close then acquire: the broker forgets the old epoch, closes the old channel (and the one a resume left behind), and sends the new acquire in the same turn, on the same ordered link. The workstation ends the old lease as it reads the close, before it reads the acquire, and grants only a terminal without a controller: there are never two. Nothing waits. A native host that still holds the old lease answers `refused-held`; nothing asks again by itself. No input of the old epoch is replayed or moved. The old page, if it comes back, is told that it lost control and does not get it back by itself.
- One acquire at a time on a terminal, until the workstation answers it: an answer names no request. Without an answer in 30 s, that request alone ends with `refused-held`; the link and its other sessions stay, and a late grant is given back. A page that leaves before the answer closes its channel, and the workstation decides for the next request.
- A record of control is read only where it can be the answer: a refusal while an acquire is asked, with no epoch or the current one; a loss with the epoch it ends; a generation and incarnation, when named, the ones of the channel. A record that ends a channel names its session, also on a channel the site has retired; a record on a channel that the site no longer knows names nothing.
- When the workstation retires channels, a lease or a session, no frame goes back to them at once: a channel that may still be allocated there is closed 5 s later, unless the workstation closes it first. A session it withdraws on any channel, also after its last page has left, or that leaves its list, also with no channel of it, leaves every page, and every grant goes, once: for the sessions of one list, once for all of them, after all their channels end. It is not shared again until a list names it again, also on a new link; one that only the list left out, as after a failed check of its workspace, is shared again as soon as a list shows it. The table below is the one state machine of these rules.
- The workstation refuses one operation with `err not-controller` and keeps its channel: the control ends there, the terminal stays. A failed check or write while a request waits answers that page, and asks nothing of the workstation. A request is refused at once while the workstation is away, or while a page that comes back waits for its answer; a request already asked ends when the workstation goes away. A stop, a resize or an input acts only under the lease it was asked under.
- Nothing changes between two open pages, for another user, or when the workstation link is cut while the pages are open.
- One audit event names the takeover: `control-taken-over`.

## Withdrawal and removal: one state machine
One per session of a workstation, held on its node (`#withdraw` in `packages/remote/src/broker/broker.ts`). A **mark** says what withdrew the session: `channel`, the workstation on one of its channels; `list`, the list shown, which left it out.

| Event \ State | **Shared** (no mark) | **Withdrawn** (mark `channel`) | **Left out** (mark `list`) |
|---|---|---|---|
| **W**: the workstation withdraws it on a channel, open, opening, left behind or retired (`term.closed {opt-out}`, `err {excluded}`) | Its pages exit with `opt-out`; its channels close 5 s later unless the workstation closes them; nothing goes back at once; every grant, ceremony, ticket and held request goes, once. → Withdrawn | Its pages exit, if any; no invalidation. → Withdrawn | Its pages exit, if any; no invalidation. → Withdrawn |
| **R**: the list shown leaves it out (a `cat.delta` removal, a whole list without it, a check of its workspace that refuses it) | Its pages exit with no cause; its channels close 5 s later; every grant goes, once, also with no channel of it; the sessions of one list all end first, then one invalidation. → Left out | No invalidation. → Withdrawn | Not in the last list shown: nothing. → Left out |
| **N**: the workstation names it (a `cat.delta` upsert, a whole list with its row) | Nothing. → Shared | The mark goes. → Shared | The mark goes. → Shared |
| **C**: a check of its workspace passes again: the list shows it, the workstation named nothing | N-A: already shown | The mark stays. → Withdrawn | The mark goes. → Shared |
| **D**: the link ends and the workstation dials again | Offline until the next list; its channels open again on the new link. → Shared | The mark stays on the node: an open while away, or at the admission of the new link, is refused; the other terminals resume. → Withdrawn | The mark stays. → Left out |
| **O**: a page opens it (`term.open`, `resume`) | Sent to the workstation. → Shared | `not-available`, nothing sent; a row still listed reads not operable and excluded. → Withdrawn | `not-available`, nothing sent. → Left out |

- Tests, `tests/control-withdrawal.test.ts`: one test per cell, `withdrawal table: <state> × <event> → <next>`, for W, R (a removal, a whole list without it), N, D and O; the C column and R by a refused check in `withdrawal table: a check of its workspace that passes again…`; R with no channel of the session (B1) and R of several sessions with a third terminal (M2) in two tests of their own. Each cell counts the invalidations, the grant of another page, the frames back and the state that follows.
- Not part of it: `revokeShare(sid)` of the server API (`h2a remote off` known to the site, with no node), unchanged.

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
- [x] `BRTC-FL6` — `attention`: section 5.4, point (2), of the specification described a release and a wait of 30 s before the new acquire. It now describes the close then the acquire in one turn, and the old lease kept up to the authorized close, under `BR1343-EX1`, as the conductor asked (`REVIEW-1343-r3` m4).
- [x] `BRTC-FL7` — `attention`: `term.closed { reason: opt-out }` on an open channel released and closed at once, and its page read a plain exit before the one with the cause. It now ends the channel and the lease without a frame back, with one exit that keeps the cause. `tests/r3-acceptance.test.ts` (SAT-19, pinned) checks that; its digest is updated.
- [ ] `BRTC-FL8` — `attention`: a frame the site sends while the workstation retires the same channel still crosses it, and the workstation cuts the link for a channel it no longer has. The site part is done: a session that leaves the list closes its channels 5 s later, unless the workstation did, tested in both orders with another terminal open. When 257 closes wait on one link at once, the oldest goes at once and can still cross (`REVIEW-1343-r3` m1). Open, owner sentropic: a close that ignores a retired channel, in `packages/cluster-mesh`.
- [ ] `BRTC-FL9` — `attention`: the page part is outside this scope: `taken-back` must not end the terminal (`ui/terminal/view.ts:896-902`), and the offline marker sent when the workstation leaves a question unanswered is the one of a cut link. Open, owner ds.
- [ ] `BRTC-FL10` — `attention`: a request that the workstation never answers ends for its page after 30 s, but the terminal takes no other request until an answer or a cut, as the rule wants, with no bound. Another terminal keeps its control and its input meanwhile (`tests/control-records.test.ts`). A bounded way out needs a fresh channel on an explicit press. Open, owner sentropic.
- [ ] `BRTC-FL11` — `attention`: after a late pong, the site closes the link; if that close is lost, the workstation redials only 47 s after its last pong, past the grace of 30 s, and the page has lost its lease by then. Both closes are tested against cluster-mesh as it runs, with its redial and the input after (`tests/control-workstation.test.ts`); the replay is not. The redial is in `packages/cluster-mesh` (`trunk-client.ts`). Open, owner sentropic.
- [ ] `BRTC-FL12` — `attention`: every session that leaves a list, a CLI that ends as well, now takes every grant and lease of the broker once, as the rule says (`REVIEW-1343-r3` B1); before, only one that a page had opened on this link did. The phone trial will show how often a passkey is asked again. Narrowing it needs the workstation to say why a row leaves its list (`packages/cluster-mesh`) or grants bound to one terminal. Open, owner: the conductor (product decision), then sentropic.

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
  - [x] Review `REVIEW-1343-r3`: B1, M1 to M4, m1 to m4 and the four partial items, each with a test seen failing on the broker before its fix (table below).
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile lint-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote SCOPE="<files>" ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote ENV=test-remote-retake`: 1241 tests, 1144 pass, 97 skipped (databases and renders), 0 fail, at `3c00e766a2`.
    - [x] `make -f packages/remote/Makefile test-remote-db ENV=test-remote-retake`: 41 of 41, then 57 of 57, at `3c00e766a2`.
    - [ ] The unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — Review and acceptance**
  - [ ] Security review by another model family.
  - [ ] Phone screen in preprod, real workstation: take control, close the page, open it again, take control.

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
