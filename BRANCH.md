# Feature: Pages PR07 publication qualification

## Objective
- [x] Finish the approved M3 publication branch on PR06 without changing production behavior.

## Scope / Guardrails
- [x] Use test-pages-final, API 9231, UI 5431 and MailDev 1231.
- [x] Keep the real worker, PostgreSQL, MinIO and existing time limits.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/artifacts/tests/commit-publication-boundary.integration.test.ts`
  - `packages/artifacts/tests/m3-*.test.ts`
  - `packages/artifacts/src/adapters/s3-versioned.ts`
  - `packages/artifacts/src/content/handler.ts`
  - `packages/artifacts/src/mcp-core.ts`
  - `packages/artifacts/src/server/publication.ts`
  - `packages/artifacts/CHANGELOG.md`
  - `packages/artifacts/package.json`
  - `api/src/services/mcp/cluster-registry.ts`
  - `api/tests/api/app-mcp-installed.test.ts`
  - `api/tests/api/app-mcp-registry.test.ts`
  - `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - `api/package-lock.json`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [x] Reproduce kill EACCES in the S3 publication fixture during parent cleanup.

## Orchestration Mode
- [x] Multi-branch, PR07 stacked on PR06.

## Plan / Todo
- [ ] **Lot 1 — Finalize integration coverage**
  - [x] Reap the worker on normal completion and cancellation.
  - [x] Verify replay, conflict and cancellation across 317 integration and end-to-end tests.
  - [ ] Merge the green PR06 base, push and check CI.
