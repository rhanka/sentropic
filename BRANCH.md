# Feature: Durable Remote sign-out

## Objective
- [ ] A sign-out of Remote holds after a restart and on every copy of the site, for Remote alone and for the shared instance.

## Scope / Guardrails
- [x] Work only in `tmp/comment-follow` on branch `feat/remote-signout`, based on `feat/remote-phone`.
- [x] The branch merges the commits of pull request 1384 and replaces it.
- [x] No container, full suite or browser suite on this machine; GitHub runs them.
- [x] No published package changed, no timeout raised, no Python.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/remote/**`
  - [x] `apps/instance/**`
  - [x] `scripts/instance/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `package-lock.json` (Remote member range only, from pull request 1384)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] BR-SIGNOUT-EX1 — `package-lock.json` records the `~0.19.8` range of `packages/remote/package.json`. Impact: one line, no resolved version change. Rollback: revert the merge.

## AI Flaky tests
- [x] No AI test touched.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** (one merge, then small commits).

## UAT Management (in orchestration context)
- [ ] One owner trial in preproduction: sign out, restart, and check that the former cookie leads to the sign-in page.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Merge of pull request 1384**
  - [x] Keep the current composition shared by Remote alone and the instance, and open the store there.
  - [x] Open the store after all credential checks and release it with the other pools.
  - [x] Keep the typed 503 answers of the chat and phone routes during an outage.
  - [x] Treat a 401 on sign-out as already signed out.
- [x] **Lot 2 — Shared instance**
  - [x] Render `session-revocations.sql` in the migration of the instance (`apps/instance/deploy/migration.mjs`).
  - [x] Check that the files of the Job and its ConfigMap agree (`apps/instance/deploy/render.test.mjs`).
  - [x] Check that the bundled host opens the store (`apps/instance/integration.mjs`).
- [x] **Lot 3 — Database without the table**
  - [x] Cover start, closed data and recovery without restart (`packages/remote/tests/session-revocation-pg.test.ts`).
- [ ] **Lot 4 — Final validation**
  - [ ] CI green: `validate-remote`, database shards (104 and 47), manifests, `test-instance`, instance image.
  - [ ] Owner trial, then remove `BRANCH.md` and merge.
