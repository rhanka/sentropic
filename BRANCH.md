# feat(artifacts): raise the per-file publication cap to 32 MiB

## Objective
- [x] Allow 32 MiB per file in Pages publication within the 64 MiB release ceiling.

## Scope / Guardrails
- [x] Use worktree `tmp/feat-artifacts-32mib-file` and `API_PORT=9597 UI_PORT=5897 MAILDEV_UI_PORT=1597 ENV=test-artifacts-32`.
- [x] Keep existing upload, storage, and serving architecture.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/artifacts/**`
  - `package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `api/package-lock.json`
  - `api/src/services/mcp/cluster-registry.ts`
  - `api/tests/api/app-mcp-installed.test.ts`
  - `api/tests/api/app-mcp-registry.test.ts`
  - `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - `api/src/services/artifacts/live/**`
  - `api/tests/unit/artifacts-live/supervisor-staging.test.ts`
  - `spec/SPEC_EVOL_PAGES_TRI_FRAMEWORK_DEMO.md`
  - `spec/SPEC_EVOL_V8_ARTIFACT_DELIVERY.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before touching conditional paths.

## Feedback Loop
- [x] Owner approved 32 MiB per file on December 18 while retaining 64 MiB per release.

## AI Flaky tests
- [x] Deterministic byte boundary and build contract tests.

## Orchestration Mode (AI-selected)
- [x] Single branch for package and build-side checks.

## UAT Management (in orchestration context)
- [x] Exercise publication through package and API tests.

## Plan / Todo (lot-based)
- [x] Lot 1 — Raise the package ceiling, align schemas and publication docs, and bump to 0.2.34.
  - [x] Cover exact limits in `publication-security.test.ts` and `build-output.test.ts`.
  - [x] Update ceiling fixtures in `build-receipt.test.ts`, `files-parity-lot1.test.ts`, and `files-parity-lot2.test.ts`.
- [x] Lot 2 — Align the trusted build, snapshot and verification limits.
  - [ ] Exercise `supervisor-staging.test.ts`, `supervisor-transfer.test.ts`, and `bootstrap-server.test.ts` in CI.
- [x] Refresh MCP version and APP-P1 compatibility pins and update the candidate test for two maximum-size files.
- [x] Pin the packed Artifacts 0.2.34 candidate in the Cluster Mesh selected tuple.
- [ ] Final validation — Verify the artifacts suite, five protected checks, and memory audit in the PR.
