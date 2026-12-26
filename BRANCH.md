# Feature: Games host routes

## Objective

- [x] Let a signed-in adult declare their age eligibility and send an opinion in the joint Games process.

## Scope / Guardrails

- [x] Work in `tmp/games-host` on `feat/games-host-routes`.
- [x] Follow CONTRACT-1 and the controlling sections of DESIGN.
- [x] Use Make for validation in a dedicated test environment with `ENV` last.
- [x] Use fake identity, database and bucket boundaries for the Games specs.
- [x] Keep the root development workspace reserved for owner development and UAT.
- [x] Use English for branch artifacts.
- [x] Leave deployment, publication and commits to the branch owner.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `apps/joint/**`
  - `packages/cluster-mesh/src/feedbacks/router*.ts`
  - `packages/remote/deploy/k8s/db/README.md`
  - `packages/remote/deploy/k8s/db/games/**`
  - `.h2a/REPORT-GAMES-HOST.md`
  - `.h2a/REPORT-MERGE.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`, `packages/auth-hono/**`
- **Exception process**:
  - Declare a `BRxx-EXn` ID with the reason, impact and rollback in `## Feedback Loop` before editing.

## Feedback Loop

- [ ] Durable session store port is owned by the parallel site-login lane.

## AI Flaky tests

- [ ] Record any nondeterministic AI test failure and obtain owner sign-off before accepting it.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** workflow, with implementation in the current worktree.
- [x] Use one integrated worktree because the Games host and feedbacks consumer checks cover the same integration.

## UAT Management (in orchestration context)

- [ ] Qualify the integrated branch at the same commit used for UAT.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm the Games worktree and active merge with the branch check.
  - [x] Review the branch rules and use `ENV=test-games-feedbacks-merge` for isolated merge validation.
- [x] **Lot 1 — Routes**
  - [x] Mount site-login and feedbacks with Games-specific identity, age and origin policy.
  - [x] Implement me, age, erase, export and session end.
- [x] **Lot 2 — Storage and host**
  - [x] Provision roles, migrate the Games schema and wire PostgreSQL, the catalog and backup erasure marks.
  - [x] Replace the placeholder with the real Games process.
- [x] **Lot 3 — Validation and handoff**
  - [x] Run named `apps/joint/tests/games-host.spec.ts` and `apps/joint/tests/games-data.spec.ts` with fakes.
  - [x] Record deployment inputs and proposed commit slices in `.h2a/REPORT-GAMES-HOST.md`.
- [ ] **Lot 4 — Main integration and final validation**
  - [x] Integrate PR #1334's streaming body cap and public response shape with the Games host.
  - [x] Keep forward-compatible rating writes enabled for Games and use the public revision in backup erasure marks.
  - [x] Typecheck the Games worker and the feedbacks source it imports.
  - [x] Rerun `apps/joint/tests/games-host.spec.ts`, `apps/joint/tests/games-data.spec.ts` and `packages/cluster-mesh/tests/feedbacks-router.spec.ts` against the merge result.
  - [ ] Verify the full Joint and cluster-mesh type checks with their standard toolchains.
  - [ ] In preprod, sign in through Google, declare adult eligibility, submit and read an opinion, export, erase and sign out.
  - [ ] Bump cluster-mesh and align release references before publication.
  - [ ] Verify PR CI and UAT before the branch owner's merge.
