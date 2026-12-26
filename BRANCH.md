# Feature: Games host routes

## Objective

- [x] Let a signed-in adult declare their age eligibility and send an opinion in the joint Games process.

## Scope / Guardrails

- [x] Work in `tmp/games-host` on `feat/games-host-routes`.
- [x] Follow CONTRACT-1 and the controlling sections of DESIGN.
- [x] Resolve and stage BRANCH.md in the existing merge.
- [x] Use named fake-backed tests in a dedicated test environment, one worker and no container.
- [x] Leave deployment, publication and commits to the branch owner.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `apps/joint/**`
  - `packages/cluster-mesh/src/feedbacks/router*.ts`
  - `packages/remote/deploy/k8s/db/README.md`
  - `packages/remote/deploy/k8s/db/games/**`
  - `.h2a/REPORT-GAMES-HOST.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`, `packages/auth-hono/**`
- **Exception process**:
  - Record the exception, impact and rollback in the feedback loop before editing.

## Feedback Loop

- [ ] Durable session store port is owned by the parallel site-login lane.

## AI Flaky tests

- [x] Fake identity, database and bucket boundaries for local test coverage.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** workflow, with implementation in the current worktree.

## UAT Management (in orchestration context)

- [ ] In preprod, sign in through Google, declare adult eligibility, submit and read an opinion, export, erase and sign out.

## Plan / Todo (lot-based)

- [x] **Lot 1 — Routes**
  - [x] Mount site-login and feedbacks with Games-specific identity, age and origin policy.
  - [x] Implement me, age, erase, export and session end.
- [x] **Lot 2 — Storage and host**
  - [x] Provision roles, migrate the Games schema and wire PostgreSQL, the catalog and backup erasure marks.
  - [x] Replace the placeholder with the real Games process.
- [x] **Lot 3 — Validation and handoff**
  - [x] Run named `apps/joint/tests/games-host.spec.ts` and `apps/joint/tests/games-data.spec.ts` with fakes.
  - [x] Record deployment inputs and proposed commit slices in `.h2a/REPORT-GAMES-HOST.md`.
