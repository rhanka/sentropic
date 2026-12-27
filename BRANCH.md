# Feature: Cluster Mesh launch environment

## Objective
- Resolve local CLI launches using the requester's PATH or the daemon PATH with user bin directories.
- Keep Muse temporary output outside its workspace and the system temporary directory.
- Confirm the detached Remote worker's exit if its control socket closes during a durable stop.

## Scope / Guardrails
- Use the existing isolated `tmp/rc25` worktree and disposable Make test targets with ENV last.
- Use fixture executables and mocked launchers.
- Keep the branch uncommitted and unpublished.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-LAUNCH-ENV.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json`
  - `packages/remote/package.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Record the reason, impact and rollback under Feedback Loop with a BRxx-EXn ID.

## Feedback Loop

## AI Flaky tests
- Use deterministic launch fixtures for all focused specs.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** in the requested isolated worktree.

## UAT Management (in orchestration context)
- Use automated fixtures in `ENV=test-cluster-mesh-launch-env`.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch with harness and confirm the 0.55.2 baseline.
  - [x] Identify focused Make targets and shared runtime copies.
- [x] **Lot 1 — Launch environment**
  - [x] Preserve requester PATH across the central attachment and verify executable availability before launch.
  - [x] Select an external scoped scratchpad for Muse.
  - [x] Add `tests/workstation/local-h2a-launch-env.spec.ts` with fixture-only coverage.
  - [x] Cover lost Remote stop replies with a live worker, an exited worker, and a stale address in `tests/workstation/refused-up.spec.ts`.
- [x] **Lot 2 — Version and verification**
  - [x] Bump Cluster Mesh to 0.55.4 and align the root lock and candidate pins.
  - [x] Run focused launch, Remote stop and package specs plus Cluster Mesh type checking.
  - [x] Write `.h2a/REPORT-LAUNCH-ENV.md` with validation and cross-repository copy details.
