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
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
  - `.security/vulnerability-register.yaml`
  - `AGENTS.md`
  - `Makefile`
  - `api/Dockerfile`
  - `api/src/services/cluster-mesh/enrollment-binding.ts`
  - `api/tests/unit/cluster-mesh/enrollment-binding.test.ts`
  - `docs/governance/kit/artifact-weight.mk`
  - `docs/governance/kit/package-lock.json`
  - `docs/governance/kit/package.json`
  - `e2e/Dockerfile`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/qualify-chat-pair.mjs`
  - `scripts/ci/tool-locks.json`
  - `scripts/security/sca-gate.test.mjs`
  - `spec/ci-cd-ten-minutes/dossier/package-lock.json`
  - `spec/ci-cd-ten-minutes/dossier/package.json`
  - `ui/Dockerfile`
  - `ui/package-lock.json`

## Feedback Loop
- [x] BR07-EX1 imports the exact PR06 base at 8c387dd9 as requested. The listed base files remain byte-identical to PR06. Revert the merge to undo the base update.
- [x] Reproduce kill EACCES in the S3 publication fixture during parent cleanup.

## Orchestration Mode
- [x] Multi-branch, PR07 stacked on PR06.

## Plan / Todo
- [ ] **Lot 1 — Finalize integration coverage**
  - [x] Reap the worker on normal completion and cancellation.
  - [x] Verify replay, conflict and cancellation across 317 integration and end-to-end tests.
  - [x] Merge the green PR06 base at 8c387dd9 and verify that only the artifacts version differs in both locks.
  - [x] Pass 1,204 unit tests, type checking and lint with three warnings.
  - [ ] Push the qualified tree and check CI.
