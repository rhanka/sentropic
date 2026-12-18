# Fix parallel invitation issues exhausting PostgreSQL retries

## Objective
- [x] Accept ten valid concurrent issues for one inviter, then refuse the eleventh with 429.

## Scope / Guardrails
- [x] Use the isolated tmp/n15-quota-parallel-issue worktree and test-quota-race with ports 9292, 5592 and 1292.
- [x] Preserve serializable writes, the quota caps, error handling and the original assertions.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/src/routes/invitations.ts`
  - `api/src/services/identity/cm-transaction.ts`
  - `api/tests/api/invitations-quotas.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`

## Pages rollout exception for PR 1263
- [x] BR1263-EX1 — Allow Makefile to expose a sequenced rollout, offline recovery and local tests. Existing deploy cannot hold IdP through API migrations. Impact is limited to explicit new targets and their validation. Revert the targets and helpers to withdraw the procedure and keep production on hold.

## Feedback Loop
- [x] Main run 50195055080 returned nine 202 responses and one 503 following 43 PostgreSQL 40001 errors.
- [x] The subject lock waits inside a serializable snapshot. A concurrent commit makes that snapshot stale at the invite_limits insert. Three outer attempts with up to three transactions each can all fail.
- [x] Reproduced HTTP 503 on three isolated runs with three inviters issuing eleven requests each. PostgreSQL persisted 26, 23 and 25 offers respectively, matching the counters.
- [x] Acquire ordered session locks for the client, inviter and hashed recipient before BEGIN on the transaction connection. Release on success or discard the connection on error. Preserve the existing retry and isolation settings.
- [x] Both parallel cases passed five consecutive runs after the change. Each inviter committed ten offers and received one 429. No new quota serialization failures or remaining advisory locks.

## AI Flaky tests
- [x] No exceptions requested.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the N15 API fix.

## UAT Management
- [x] Verify the HTTP response and persisted quota on PostgreSQL. No UI, browser extension or IDE changes.

## Plan / Todo (lot-based)
- [x] Lot 0 — Check the branch and inspect the endpoint failure.
- [x] Lot 1 — Reproduce the concurrent requests locally and identify the failing SQL statement.
- [x] Lot 2 — Fix the cause and repeat api/tests/api/invitations-quotas.test.ts in isolation.
- [x] Lot 3 — Check api/tests/api/invitations-*.test.ts, api/tests/unit/invitations-quotas.test.ts, api/tests/unit/identity/cm-transaction-failure-log.test.ts, API types and lint.
- [ ] Lot 4 — Verify the required PR checks and review threads. Leave the merge to the conductor.
