# Feature: Remote screen — conversation first, terminal second (`feat/remote-screen-ds-lot1`)

## Objective
- [ ] The Remote page opens a session on its conversation, without waiting for the terminal: a list with one human name for each session, a reading that stays in place while text arrives, a field that is always open and sends in one gesture, and the terminal one tap away.

## Scope / Guardrails
- [x] Transfer `TRANSFER-REMOTE-PAGES-2312`, column « ds: screen » of lots 1, 3 and 4; owner requirements R1, R4, R5 and R6. Base form: the Opus proposal of ds, enriched by Astra (`DS-CHOICE-REMOTE-2312`).
- [x] Started from `origin/main` at `fab25f9dcd`, moved to `e2b5bfb286` before the first commit, because the merged #1342 rewrote the same terminal files.
- [x] Not changed: the server, the workstation, who may see or control a session, the step-up proof, the CSP, the locks of the dependencies.
- [x] The ds extensions are not published: the page is written against their contract, `packages/remote/src/ui/ds/contract.ts`.
- [x] Order of the owner for this session: no install, no build, no container, no browser bench. The tests are written, not executed here.
- [x] Commits of at most 150 changed lines; no attribution trailer; nothing pushed and nothing merged from this session.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/**`
  - `packages/remote/build.mjs`
  - `packages/remote/equivalence.json`
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `apps/**`, `packages/cluster-mesh/**` and the server side of `packages/remote/src`.
- **Conditional Paths**: `packages/remote/package.json` and its lock, for the ds elements bump (`BRRS-EX1`).
- **Exception process**: `BRRS-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [ ] `BRRS-FL1` — `attention`: `@sentropic/design-system-elements/chat-code` needs a version above the locked 0.24.1. The bump and `make -f packages/remote/Makefile lock-remote` need the network and a container. Until then the bundle, and the one test that builds it, fail by design.
- [ ] `BRRS-FL2` — `attention`: four server contracts are written on the page side and are not served yet: the conversation without a terminal view, the history page, the stop of a turn, the summary of a session in the list.
- [x] `BRRS-FL3` — `clarification`: `fix/remote-followups` (`fad844e739`) is taken over here line by line; that branch closes without a merge.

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
  - [ ] One human name for each session, a state only when it helps, the requests first, never an identifier.
- [ ] **Lot 3 — Conversation first**
  - [ ] The conversation opens at once and stays in place while text arrives; the older turns load on demand.
  - [ ] On a conflict the page freezes, reads again and restores the place by its stable identifier.
  - [ ] A tool that gives no conversation is named, with the terminal as the way out.
- [ ] **Lot 4 — Field always open**
  - [ ] Take control and send in one gesture, a square to stop, a draft that survives every state.
- [ ] **Lot 5 — Terminal as the second view**
  - [ ] Five states; the last content stays during a cut.
- [ ] **Lot 6 — Gate**
  - [ ] Bump of the ds elements and lock, then `make -f packages/remote/Makefile typecheck-remote` and `test-remote`.
  - [ ] Captures of the browser gate at 1440, 768 and 412 px, light and dark.
