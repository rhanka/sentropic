# Fix: Take control back from a page that is gone (`fix/remote-retake-control`)

## Objective
- [ ] A page closes while it holds control. The same person opens Remote again and takes control at once, instead of reading "another connection has control" with no way out.

## Rule
- An acquire that meets a lease on the same terminal takes it over at once when all hold: the page of the holder is gone (its browser has no socket and the lease is in grace), and the holder is the same user, in the same tenant and mesh, as the requester.
- The acquire passes every check it passes today (base, opt-in, session, grant or passkey, audit, deadlines): none removed, none added. The takeover happens only when the acquire is authorized, never at a mere request: a refused or abandoned request leaves the old lease as it is.
- Order: the old epoch is forgotten by the broker and released on the workstation, on the old channel; the broker waits for the answer of the workstation; then it sends the new acquire. No input of the old epoch is replayed or moved. The old page, if it comes back, is told that it lost control and does not get it back by itself.
- The wait is bounded by the deadline of an acquire (30 s). Without an answer the new request ends with `refused-held`. If the new page leaves during the wait, control stays free. A second request during the wait is `refused-held`.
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
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.github/**`, `apps/**`, `spec/**` and `packages/cluster-mesh/**`; and `packages/remote/src/ui/**`.
- **Conditional Paths**: `spec/SPEC_EVOL_REMOTE_FASTLANE.md`, under `BRTC-EX1` only.
- **Exception process**: `BRTC-EXn`, reported to the conductor with rationale, impact and rollback before use.
  - `BRTC-EX1`, asked by the conductor on 23 December 2026, who reports the agreement of sentropic: sections 5.4 and 7.5 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` stop stating the opposite of the rule. Reason: the specification has to describe the takeover before it is merged. Impact: none on the program. Rollback: revert the commit.

## Feedback Loop
- [ ] `BRTC-FL1` — `attention`: the phone-size trial measured 60.9 s before a reloaded page could take control. The grace of the server is 30 s. The rest is in the page: after `refused-held` it keeps its passkey step open and its button grey for up to 60 s (`packages/remote/src/ui/step-up/port.ts`). Nothing is sent to a refused page when control becomes free, so it has to ask again. Both belong to the pages, outside this branch.
- [ ] `BRTC-FL2` — `attention`: the workstation answers a refused or ended control with the channel and the session only, without the generation and incarnation of the terminal. The broker ignored those answers; it now reads them. The records themselves belong to `packages/cluster-mesh`.
- [ ] `BRTC-FL3` — `attention`: if the workstation link is also cut after the page is gone, the workstation keeps its own lease for 30 s after the cut and no channel is left to release it on: the request stays `refused-held` until then.
- [ ] `BRTC-FL4` — `attention`: the broker sends no ping to the pages. A page that disappears without closing its connection still counts as open, and the takeover does not apply to it.
- [x] `BRTC-FL5` — `attention`: `spec/SPEC_EVOL_REMOTE_FASTLANE.md` stated the former rule in sections 5.4 and 7.5. Amended under `BRTC-EX1`.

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
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile lint-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote SCOPE="<files>" ENV=test-remote-retake`
    - [ ] Full suite and the unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — Review and acceptance**
  - [ ] Security review by another model family.
  - [ ] Phone screen in preprod, real workstation: take control, close the page, open it again, take control.
