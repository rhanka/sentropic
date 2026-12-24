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

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: three small server changes on the same files, one test cycle.

## Plan / Todo (lot-based)
- [ ] **Lot 1 — The size of the terminal reaches the page (§4, relay)**
  - [ ] `x-term-size` of an open terminal, of its session and incarnation, with two integers from 1 to 65,535, updates the size and goes to the page in order with the output: no credit, never a `term.resize`. Anything else is ignored and cuts nothing.
  - [ ] Tests: `tests/workstation-size-relay.test.ts`, seen red first. Pull request 1 owns `tests/workstation-size.test.ts`; a separate file keeps the two pull requests apart.
- [ ] **Lot 2 — Older messages can be read (§2)**
  - [ ] `GET /api/v1/chat/sessions/:sid/history[?before=<16 hex>]`, after the checks of the two other actions; `authorized()` again after the wait.
  - [ ] `chat/history.ts`: one object per feed, one request at a time, the pages kept and served again, bounds per page and per view, every record checked, only `started` and `user_message` among the statuses.
  - [ ] `x-sx-history` only while the watch is live; `x-sx-page` back through the watch. No credit, no journal, no live cursor, no log.
  - [ ] Tests: `tests/chat/older.test.ts`, seen red first.
- [ ] **Lot 3 — The list says that a session waits (§5)**
  - [ ] The trunk adapter lets `x-sx-summary` and `x-workstation-name` of channel 0 through on a live link, and nothing else.
  - [ ] `broker/notices.ts`: summaries by session, 512 at most, shown on a row of the same share only; the name rules of `CM-RECORDS.md`. Cleared with the watch, the list and the link; a summary leaves with its row.
  - [ ] The list goes out once a second at most; a row that a summary would take above 7 KiB goes without it.
  - [ ] Tests: `tests/workstation-notices.test.ts` and one more in `tests/trunk-v1.test.ts`, seen red first.
- [ ] **Lot 4 — Gate**
  - [ ] `make -f packages/remote/Makefile typecheck-remote` and `test-remote`.
  - [ ] `make -f packages/remote/Makefile test-remote-db`.
  - [ ] Lab replay, after merge of the image: see "What the lab replays" in the spec.
