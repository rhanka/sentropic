# Feature: Limits and suspension in cluster-mesh 0.57.0

## Objective
- [x] Let any module of the instance limit the uses of an account and suspend it for growing times after bad results, with settings chosen by the operator.

## Scope / Guardrails
- [x] Scope limited to `packages/cluster-mesh` and the CI scope of the new tests.
- [x] Two new tables, created by the host in a release step. No table is created at start.
- [x] No application uses this entry yet: Pages does in a later branch.
- [x] Make targets for commits and scope checks, with `ENV=test-861-gaps` last for the host harness.
- [x] Development in the isolated worktree `tmp/conductor-perf` on branch `feat/cluster-mesh-security`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
  - [x] `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (own version string)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths**: `Makefile`, one line (BR057-EX1).

## Feedback Loop
- [x] BR057-EX1: the PostgreSQL lane of the CI also runs `tests/security-`. Reason: the limits and strikes must be proved on real PostgreSQL. Impact: one more scope in an existing lane. Rollback: remove the line.

## Plan / Todo (lot-based)
- [x] **Lot 1**: settings, suspension, limits, strikes, tables, tests on both stores.
- [ ] **Lot 2**: CI green, review, publication on npm.
- [x] **Lot 3**: complete the 0.57.0 module follow-up checks.
  - [x] Add the PostgreSQL quota decision.
  - [x] Apply the suspension gate to admission.
  - [x] Use one store clock for admission and reporting.
  - [x] Issue a persistable permit for each admitted action.
  - [x] Share the report setup across the suspension tests.
  - [x] Record reports against their admission permits.
  - [x] Verify delayed, retried and concurrent reports.
  - [x] Reopen immediately when cancelling a closing report.
  - [x] Bound database waits and return a retryable refusal.
  - [x] Add the hourly quota window to PostgreSQL.
  - [x] Apply hourly quotas through settings, memory and decisions.
  - [x] Purge idle quota rows when called by the host.
  - [x] Add PostgreSQL retention for reports and their suspension history.
  - [x] Purge expired reports while preserving remembered steps.
  - [x] Ship a checksummed PostgreSQL manifest for hosts.
  - [x] Require validated settings when creating the module.
  - [x] Expose assistant refusal text and administrator audit actors.
  - [x] Enforce opaque application, action and account keys.
  - [x] Verify that both stores report the same expired quota windows.
  - [x] Limit the token offset to JWT masking and update the release notes.
  - [x] Verify the focused tests on PostgreSQL, type-check the entry and load it from a local archive.
- [x] **Lot 4**: confirm the original Remote worker's exit after a lost stop reply and test the exit orders and signal refusals.
- [x] **Lot 5**: expose the publishing helpers through `./workstation/publish-client` and verify its export and import boundaries.
