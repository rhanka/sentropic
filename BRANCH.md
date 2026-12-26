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
  - `.h2a/REPORT-GAMES-FIX.md`
  - `.h2a/REPORT-GAMES-FIX-2.md`
  - `package-lock.json`, `api/package-lock.json`
  - `packages/cluster-mesh/package.json`, `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/package.json`
  - `packages/remote/equivalence.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`, `packages/auth-hono/**`
- **Exception process**:
  - Declare a `BRxx-EXn` ID with the reason, impact and rollback in `## Feedback Loop` before editing.

## Feedback Loop

- [ ] Verify durable subject-wide Games session revocation after erasure and central account disablement before public launch. See the Joint README and Games database runbook.
- [x] BR04-EX1 — narrow the fake IdP input in `packages/auth-hono/tests/__fixtures__/site-login/fake-idp.ts` for the existing Joint typecheck. Test fixture only. Revert with the Joint spec inclusion if needed.
- [x] BR04-EX2 — Allow auth-hono site-login compatibility fixes, the patch version and changelog. Applies to TypeScript and the linked workspace lock metadata. Roll back together with the Joint source integration if needed.

## AI Flaky tests

- [ ] Record any nondeterministic AI test failure and obtain owner sign-off before accepting it.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** workflow, with implementation in the current worktree.
- [x] Use one integrated worktree because the Games host and feedbacks consumer checks cover the same integration.

## UAT Management (in orchestration context)

- [x] Track integrated-branch UAT in the applicable lot at the same commit as the branch under qualification.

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
  - [x] Bump cluster-mesh and align release references before publication.
  - [ ] Verify PR CI and UAT before the branch owner's merge.
- [ ] **Lot 5 — Games review rework**
  - [x] Address review findings 1, 2, 4, 5, 6, 7, 8 and 10 and record validation in `.h2a/REPORT-GAMES-FIX.md`.
  - [x] Run the focused Joint typecheck and `apps/joint/tests/games-host.spec.ts`, `apps/joint/tests/games-data.spec.ts` with one worker in `ENV=test-games-review`.
  - [ ] Qualify the Games database restore runbook in preprod before public launch.
- [ ] **Lot 6 — Second Games review rework**
  - [x] Cover post-authentication quotas and operational logs in `apps/joint/tests/games-host.spec.ts`.
  - [x] Cover restored catalogs, replay logs and queued erasure in `apps/joint/tests/games-data.spec.ts`.
  - [x] Bump auth-hono to 0.19.6 and align linked lock metadata.
  - [ ] Lot gate:
    - [ ] `make -f apps/joint/Makefile typecheck-joint lint-joint test-joint ENV=test-games-fix2-final`
    - [ ] `make -f packages/remote/Makefile test-remote SCOPE=tests/relocation-equivalence.test.ts ENV=test-games-fix2-remote`
  - [x] Record release gates for session revocation, ingress limits and bounded erasure replay in the Joint README and Games database runbook.
  - [x] Record validation and the invitation quota investigation in `.h2a/REPORT-GAMES-FIX-2.md`.
