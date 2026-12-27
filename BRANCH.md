# Feature: Cluster Mesh launch environment

## Objective
- Complete the daemon PATH at startup and handover. Keep PATH out of MCP attachments.
- Require a private external scratchpad and a HOME outside the worktree for Muse.
- Use only the original Remote worker's verified exit to confirm an unanswered stop.

## Scope / Guardrails
- Use the existing isolated `tmp/rc25` worktree and disposable Make test targets with ENV last.
- Use fixture executables and mocked launchers.
- Keep the branch uncommitted and unpublished.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-LAUNCH-ENV2.md`
  - `.h2a/REPORT-LAUNCH-ENV3.md`
  - `.h2a/REPORT-LAUNCH-ENV4.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json`
  - `packages/remote/package.json`
  - `spec/SPEC_EVOL_CLUSTER_MESH_CENTRAL_CONTROL_PLANE.md`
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
- [x] Verify the branch with harness and retain the 0.55.4 release pins.
- [x] Use the completed daemon PATH for central launches and leave CLI lookup to the runtime.
- [x] Validate reused Muse scratchpads and reject HOME inside the worktree in `tests/workstation/local-h2a-launch-env.spec.ts`.
- [x] Check the original runner after a lost reply and cover a live successor in `tests/workstation/refused-up.spec.ts`.
- [ ] Run the focused launch and Remote stop specs and Cluster Mesh type checking above the 40000M disk floor.
- [x] Record verification in `.h2a/REPORT-LAUNCH-ENV2.md`.
