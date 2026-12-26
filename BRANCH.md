# Feature: Supervise Games in the joint program

## Objective
- [x] Add Games as an optional process function in the joint program.

## Scope / Guardrails
- [x] Use the isolated `tmp/joint-games` worktree on `feat/joint-games-process`.
- [x] Use Make with `ENV` last and a dedicated `test-joint-games` environment.
- [x] Keep all new code and documentation in English.
- [x] Limit Games to a health-only placeholder.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `apps/joint/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - [ ] Declare a `BRxx-EXn` in the Feedback Loop before changing a conditional or forbidden path.

## Feedback Loop
- [x] Record the requested handoff in `.h2a/REPORT.md`.

## AI Flaky tests
- [x] No AI suites in this lot.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (one worktree and validation cycle).
- [ ] **Multi-branch**

## UAT Management (in orchestration context)
- [x] No UI changes. Validate on the integrated branch with named supervisor and HTTP tests.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the project rules, joint README, brief and design.
  - [x] Confirm the isolated branch and check the joint Make targets.
  - [x] Use isolated loopback ports for test fixtures.
- [x] **Lot 1 — Games supervision**
  - [x] Add process IPC, RSS monitoring and process-group shutdown.
  - [x] Isolate core probes from Games and report the cooldown in `/functions`.
  - [x] Wire the health-only Games placeholder and its production opt-in.
  - [x] Lot gate on the host
    - [x] API tests `config.test.ts`, `health.test.ts`, `supervisor.test.ts`, `games-process.test.ts`, `games-placeholder.test.ts`.
    - [ ] Node 26 image and real-product suites.
- [x] **Lot 2 — Docs consolidation**
  - [x] Document settings, limits, probes and restart behavior in `apps/joint/README.md`.
- [ ] **Lot 3 — Final validation**
  - [x] Typecheck and lint flags for the joint sources and five named suites.
  - [ ] Full typecheck with the image toolchain.
  - [ ] PR, CI and rollout gates deferred by the brief.
