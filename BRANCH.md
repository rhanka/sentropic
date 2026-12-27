# Feature: Extract Games from the joint host

## Objective
Restrict the joint host to Pages and Remote. Build and qualify a standalone Games service with its own database boundary.

## Scope / Guardrails
- [x] Work in the supplied `tmp/joint-iso` worktree.
- [x] Keep `ENV` last on Make commands and use a dedicated CI test environment.
- [x] Use static checks locally. Leave container builds, image checks and tests to CI.
- [x] Use English for repository content. Leave Git commits, pushes and image publication for owner authorization.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-GAMES-EXTRACT.md`
  - `.h2a/REPORT-JOINT-CI-FIX.md`
  - `apps/joint/**`
  - `apps/games/**`
  - `packages/remote/deploy/k8s/db/README.md`
  - `packages/remote/deploy/k8s/db/games/**`
  - `packages/remote/equivalence.json`
  - `scripts/ci/ci-expected-results.test.mjs`
  - `scripts/security/sca-gate.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/ci.yml`
  - `apps/games/Makefile`
- **Exception process**:
  - [x] Record BR01-EX1 and its impact and rollback in the feedback loop.
  - [x] Record BR01-EX2 and BR01-EX3 before editing the workflow and Games Makefile.

## Feedback Loop
- [x] BR01-EX1 permits editing `.github/workflows/ci.yml` to select and run the build-only Games validation job. The job has read-only repository permissions. Rollback removes its job and path selection.
- [x] BR01-EX2 permits editing `.github/workflows/ci.yml` to include Games in the required verdict and capacity capture. This makes cleanup wait for Games and lets a selected Games failure block the verdict. Rollback reverts the two workflow dependency entries.
- [x] BR01-EX3 permits editing `apps/games/Makefile` to mount bounded writable scratch space for test fixtures. The Games test container keeps a read-only root and no external network. Rollback reverts the test-only mount.
- [ ] Deferred pending owner authorization and the auth-hono 0.19.8 release. See the extraction report for policy, revocation, deployment and publication follow-ups.

## AI Flaky tests
- [ ] Any acceptance requires an identified failure signature and explicit owner sign-off.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single integration branch on main).

## UAT Management (in orchestration context)
- [ ] Qualify the standalone service behind closed ingress in a later deployment lot.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm branch and baseline with the harness and identify the joint CI gates.

- [ ] **Lot 1 — Remove Games from joint**
  - [x] Reject Games selectors and variables before any listener.
  - [x] Remove process supervision, Games image inputs and shared rollout instructions.
  - [ ] CI runs `config.test.ts`, `startup-isolation.test.ts`, `health.test.ts`, `memory.test.ts`, `supervisor.test.ts` and `worker-typescript.test.ts`.
  - [ ] CI runs `pages-alone.test.ts`, `remote-real.test.ts`, `remote-worker.test.ts` and the existing joint image gates.

- [ ] **Lot 2 — Extract Games**
  - [x] Define the standalone image and entry point using the two existing Node pins and a dedicated lock.
  - [x] Move SQL and guard the `games` database and role.
  - [ ] CI runs `games-data.spec.ts`, `games-host.spec.ts`, `games-process.test.mjs` and the image layer check.

- [ ] **Lot 3 — Final validation**
  - [x] Verify syntax, lock closure, workflow selection, digest parity and branch scope statically.
  - [ ] CI confirms the acceptance criteria in `.h2a/REPORT-GAMES-EXTRACT.md`.
