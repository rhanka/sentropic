# Feature: Detached Remote stop proof

## Objective

- [x] Confirm the recorded runner's exit after a lost stop reply.

## Scope / Guardrails

- [x] Use the existing fix/remote-kill-stop-proof worktree and origin/main base.
- [x] Use one disposable Make test container at a time with ENV last.
- [x] Keep branch changes uncommitted and package versions and locks intact.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/src/workstation/**`
  - [x] `packages/cluster-mesh/tests/workstation/**`
  - [x] `packages/cluster-mesh/CHANGELOG.md`
  - [x] `.h2a/REPORT-REMOTE-KILL.md`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `**/package.json`
  - [x] `**/package-lock.json`
- [x] **Conditional Paths (allowed only with explicit exception)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

## Orchestration Mode (AI-selected)

- [x] Work in the existing branch.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the branch and testing rules.
  - [x] Check the branch with harness and confirm the origin/main base.
- [x] **Lot 1 — Stop proof**
  - [x] Reproduce a reset during child shutdown using `remote-kill-stop-proof.spec.ts`.
  - [x] Use the original process identity for bounded exit proof and preserve fail-closed handling.
  - [x] Exercise reset, EOF, live runner, PID reuse, restart, unreadable identity and answered stop.
- [x] **Lot 2 — Final validation**
  - [x] Run the scoped specs and cluster-mesh typecheck.
  - [x] Record the cause, callers and verification results.
