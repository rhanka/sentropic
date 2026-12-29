# Fix: Local scheduler stop before the child exists

## Objective
- [x] A stop always leaves one witness, also before the child process exists and while the witness is written.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/local-scheduler/**`
  - [x] `package-lock.json`
  - [x] `spec/SPEC_EVOL_LOCAL_SCHEDULED_TASKS.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `**/Makefile`
  - [x] `**/Dockerfile*`
  - [x] `**/docker-compose*.yml`
  - [x] `**/ci.yml`
  - [x] `scripts/ci/**` (except the files of BRLS-EX1)
- [x] **Conditional Paths**:
  - [x] BRLS-EX1: `scripts/ci/ci-affected-set-lanes{,.test}.mjs`, `scripts/ci/ci-affected-set-git.test.mjs`, `scripts/ci/consumer-contracts.test.mjs`. Rationale: a root lock change must select the lanes that `consumer-contracts` requires. Impact: the API lane runs for each root lock change. Rollback: revert these files.

## Feedback Loop
- [x] The check `validate-local-scheduler` failed twice on 2026-12-29 at `systemd-ci-suite.mjs:147`.

## Orchestration Mode
- [x] Mono-branch, two commits taken from the correction of 2026-12-23.

## Plan / Todo
- [x] Listen for a stop before the child exists, until its witness is written.
- [x] Test the stop in that gap, in the unit suite and under systemd.
- [ ] CI green on the current main.
