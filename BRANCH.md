# Feature: Back off between identity read attempts

## Objective

- [x] Give serializable identity reads time to recover from concurrent writes during workspace authentication.

## Scope / Guardrails

- [x] Work in `tmp/conductor-perf` on `fix/identity-read-backoff`.
- [x] Keep the three-attempt and ten-second request read limits.
- [x] Use Make for automated test campaigns in dedicated environments with `ENV` last.
- [x] Leave implementation and tests unstaged for conductor validation without containers in this run.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-IDENTITY-READ-BACKOFF.md`
  - `api/src/services/identity/cm-transaction.ts`
  - `api/src/services/identity/cm-auth-binding.ts`
  - `api/src/routes/invitations.ts`
  - `api/tests/unit/identity/cm-transaction-read-retry.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record the exception ID, rationale, impact and rollback in the feedback loop before changing a conditional or forbidden path.

## Feedback Loop

- [x] Trace `POST /api/v1/workspaces` from the required authentication middleware through the default workspace lookup.
- [x] Review session authentication and invitation lookups for stacked read retries.

## AI Flaky tests

- [x] Use deterministic contention tests without extending timeouts.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Apply one read retry policy and validate it in the same worktree.

## UAT Management (in orchestration context)

- [ ] Conductor to qualify workspace creation on the integrated branch via the existing E2E coverage.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the repository rules and the identity-read backoff spec.
  - [x] Verify the expected branch with the harness branch check.
  - [x] Define file scope and identify the focused API and E2E validation lanes.
- [ ] **Lot 1 — Read backoff**
  - [x] Use the existing jittered delay between attempts on fresh transactions.
  - [x] Remove redundant read retry wrappers and retain the write retry path.
  - [x] Cover transient and persistent serialization failures, the shared deadline, unrelated failures and bound reads in `api/tests/unit/identity/cm-transaction-read-retry.test.ts`.
  - [ ] Lot gate
    - [ ] **API tests** — `make test-api-unit SCOPE=tests/unit/identity/cm-transaction-read-retry.test.ts ENV=test-identity-read-backoff`
    - [ ] **E2E tests** — rerun the existing workspace creation coverage from CI's test-e2e (2) lane.
- [ ] **Lot 2 — Final validation**
  - [ ] Conductor to run API typecheck and lint.
  - [ ] Conductor to verify branch CI.
