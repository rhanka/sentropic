# Feature: Open a terminal that already has output (`fix/remote-terminal-open`)

## Objective
- [x] A shared session that already has output shows it: the site and the workstation no longer wait for each other. An open without an answer ends in a message and a retry button, never in a silent black screen.

## Scope / Guardrails
- [x] From `origin/main` at `59a61ffc03`; isolated worktree `tmp/remote-terminal-open`.
- [x] Make-only; `ENV=test-remote-open` last, ports 8797, 5183 and 1097. Heavy gates run in the CI.
- [x] Not changed: who may see or control a terminal, the checks before any output reaches the page, the credit limits, the routes, the CSP, the database, the look of the pages.
- [x] Commits of at most 150 changed lines, the generated lock aside; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.github/**`, `apps/**` and `packages/cluster-mesh/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRRT-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [x] `BRRT-FL1` — `clarification`, root cause: h2a answers the open of a terminal with output only once it holds credit; the site gave credit only after that answer. The published 0.98.13-rc.16 and a local copy of rc.19 both do so, shown by running their terminal bridge in memory.
- [ ] `BRRT-FL2` — `attention`: the interoperability gate missed the defect, because its terminal was empty at the first open. Its pin stays unchanged here: h2a 0.98.13-rc.16 bundles parse5 7.3.0 inside its own archive, which `overrides` cannot replace and `security-sca-gate` refuses. No exception is added. The two new cases and the new pin wait on `test/remote-h2a-rc16` for an h2a release that bundles parse5 8.1.1 or later.
- [ ] `BRRT-FL3` — `attention`: h2a drops its whole link when a credit reaches a channel it has just refused. The credit therefore leaves right behind the open, without a delay: a refusal that needs any input or output of the workstation comes after it and is harmless. A refusal h2a decides at once, for a session that ended or was withdrawn while the open travelled, can still drop the link; h2a then reconnects by itself. The durable repair belongs to `packages/cluster-mesh`: ignore a credit or a close for a channel already retired.
- [ ] `BRRT-FL4` — `attention`: until then, the published rc.16 is covered outside the CI only: its terminal bridge run in memory, and the real journey on a phone screen.
- [ ] `BRRT-FL5` — `attention`: the real journey on a phone screen, with timings, is the acceptance of this branch; green tests are not enough.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one test cycle.

## UAT Management (in orchestration context)
- The owner opens, on his phone in preprod, a shared session that already has a long history.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Reproduce the black screen with the published workstation bridge.
- [ ] **Lot 1 — The open**
  - [x] The page sends its window with the open; the broker relays it, bounded, before the answer.
  - [x] A window that follows a refused open no longer closes the page; a write finished after a cut credits nothing on the next connection.
  - [x] « Reconnecting… » leaves as soon as the page is connected again; after 10 seconds without an answer, a message and a retry.
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-open`
    - [x] Broker, terminal, shell, catalogue and baseline tests: 103 passed; the two new broker tests fail on the broker of main.
    - [x] `make test-security-sca-gate-unit ENV=test-remote-open`
    - [ ] Full suite and the unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — The real journey**
  - [ ] Phone screen, real h2a rc.16, a session with a long history: open, read, take control, send, read the answer, leave 60 seconds, come back; seconds and captures for each step.
