# Feature: Speed up comment coverage reads

## Objective
- Reduce redundant PostgreSQL map lookups on the Pages bulk comment read.

## Scope / Guardrails
- [x] Use the isolated `tmp/comments-coverage` worktree.
- [x] Reserve local `ENV=test-comments-coverage` for source tests and static checks.
- [x] Run PostgreSQL measurements in the existing disposable CI comments lane.
- [x] Preserve the current-root visibility check, chain depth and cycle rules.
- [x] Use make only for validation and commit commands. Pass `ENV` last.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/comments/listing-page.ts`
  - `packages/cluster-mesh/src/comments/authority-projection.ts`
  - `packages/cluster-mesh/src/comments/listing-heads.ts`
  - `packages/cluster-mesh/src/comments/listing-state.ts`
  - `packages/cluster-mesh/src/comments/postgres-queries.ts`
  - `packages/cluster-mesh/src/comments/thread-order.ts`
  - `packages/cluster-mesh/src/comments/bulk-listing.ts`
  - `packages/cluster-mesh/src/comments/command-services.ts`
  - `packages/cluster-mesh/src/comments/postgres.ts`
  - `packages/cluster-mesh/src/storage/postgres/installed*.ts`
  - `packages/cluster-mesh/src/storage/postgres/read-batch.ts`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/package*.json`
  - `packages/cluster-mesh/tests/comments-coverage-*.spec.ts`
  - `packages/cluster-mesh/tests/storage/comments-coverage-probe.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/package.json`
  - `package-lock.json`
  - `api/package-lock.json`
  - `ui/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record any exception in the feedback loop with its reason, impact and rollback.

## Feedback Loop
- [x] PostgreSQL and browser tests are CI-only for this branch due to local disk pressure.
- [x] Defer aggregate bulk response budgeting to a separate capacity change. Per-query budgets remain in effect.

## AI Flaky tests
- [x] No AI test exceptions requested.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (one integrated scope and CI run).

## UAT Management (in orchestration context)
- [x] The read response and UI behavior are covered through the existing qualification suites.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm branch, worktree and scope boundaries.
  - [x] Trace the resource, thread and lifecycle reads that form a bulk page.
- [x] **Lot 1 — Coverage query and PostgreSQL proof**
  - [x] Read shared coverage nodes once per lookup.
  - [x] Cover cycles, depth, malformed parents, barriers and disposed nodes.
  - [x] Add a CI comparison of both SQL versions on 120 threads with replies and edits in the CI comments lane.
- [x] **Lot 2 — Final validation**
  - [x] Run Cluster Mesh typecheck, lint and scoped source tests.
  - [x] Bump Cluster Mesh and synchronize its version references and lock metadata.
  - [x] Open a draft PR and read the PostgreSQL measurements in CI.
- [ ] **Lot 3 — Bulk page reads**
  - [x] Batch child reads at one root and compare authority, availability, ordering, and continuation with the previous page.
  - [x] Record SQL by caller and statement, map lookups and timings in the CI coverage page test.
  - [x] Prepare the Pages integration and qualify it against the candidate archive.
  - [x] Check non-string coverage parents against the pre-change SQL in both read paths.
  - [x] Order batched SQL rows by the keys used by each paginated or positional reader.
  - [x] Verify each ordered UNION arm supplies its key to the window function.
  - [x] Finish authority checks and settle queued batch statements before returning a bulk page.
  - [x] Withhold child data on final authority denial and abort ambient completion on later revocation.
  - [x] Explicitly narrow rejected authority checks for the CI TypeScript version.
  - [x] Keep the measured 24-thread page within 32 SQL statements in CI.
  - [x] Compare distinct listing seeds with the legacy SQL and use measured reads for benchmark timings.
  - [ ] Regenerate the Pages standalone lock after the registry release.
