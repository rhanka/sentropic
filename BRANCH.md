# Feature: Keep the terminal when the workstation is away (`fix/remote-keep-terminal`)

## Objective
- [x] A cut of the workstation link no longer closes the terminal on the page: the content stays, nothing can be typed, and the same terminal resumes when the workstation returns. The end of one session no longer cuts the link of all the others.

## Scope / Guardrails
- [x] From `origin/main` at `fab25f9dcd`; isolated worktree `tmp/remote-keep-terminal`.
- [x] Make-only; `ENV=test-remote-keep` last, ports 8798, 5184 and 1098. Heavy gates run in the CI.
- [x] Not changed: who may see or control a terminal, the checks of the site before any output or input, how long a control or a proof lasts, the routes, the CSP, the database, the look of the pages.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.github/**`, `apps/**` and `packages/cluster-mesh/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRKT-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [x] `BRKT-FL1` — `clarification`, root cause: at a cut the site sends an empty list marked offline and keeps the terminal and its control for 30 seconds; the page read that list as the end of the session and closed the terminal.
- [ ] `BRKT-FL2` — `attention`: the cuts themselves come from the workstation, which waits on its disk past the 6 seconds of the site. That repair belongs to `packages/cluster-mesh`, outside this branch.
- [ ] `BRKT-FL3` — `attention`: a key revoked while its workstation is away leaves the content already received on the page of the owner, without input or new output, until the page is closed or the site is stopped.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one test cycle.

## UAT Management (in orchestration context)
- The owner keeps a shared session open on his phone while the workstation link drops and returns.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Show the defect: the page sends `term.close` on the offline list.
- [ ] **Lot 1 — The cut**
  - [x] One ended session closes its channel, not the link; a new try takes a new channel.
  - [x] An offline list holds the terminal; the next list resumes it, or closes it if the session is gone.
  - [x] After 30 seconds the page says that the workstation is away; a stop still empties the screen at once.
  - [x] A page that reconnects while the workstation is away waits; the conversation stays on screen.
  - [x] Back on the page or on the network, a waiting page reconnects at once.
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-keep`
    - [x] `make -f packages/remote/Makefile lint-remote ENV=test-remote-keep`
    - [x] Targeted tests, among them the real page on the real broker in `tests/workstation-cut.test.ts`; seven fail when the page closes on the offline list as before.
    - [ ] Full suite and the unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — Acceptance**
  - [ ] Phone screen in preprod, real workstation: cut, wait, return, type.
