# feat(git-live): permanent SLOC series per PR, day, week and month

## Objective
- [ ] Implement sentropic-side permanent Git Live SLOC increments (DESIGN-r4) on top of PR #1251 without duplicating `@sentropic/agent-stats-core/sloc` rules.

## Scope / Guardrails
- [ ] Ports: `API_PORT=9621 UI_PORT=5921 MAILDEV_UI_PORT=1621 ENV=test-gitlive-sloc`.
- [ ] Make-only workflow with `DOCKER_CONTEXT=kiri`, atomic commits under 150 lines, no attribution trailers.
- [ ] Do not duplicate `@sentropic/agent-stats-core/sloc` rules; report missing upstream exports cleanly.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.dockerignore` (restore the production build context rules)
  - `api/Dockerfile` (restore the toolbox build inputs)
  - `Makefile` (SLOC-CI-EX1, API unit test mount only)
  - `api/package-lock.json` (cluster-mesh workspace version after main integration)
  - `spec/CLI5_PRODUCT.md`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/live/**`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/live-sloc-*.spec.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/engram-live-contract-probe.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `package-lock.json`
  - `api/src/db/live-sloc-schema.ts`
  - `api/src/db/control-schema.ts`
  - `api/drizzle/control/0026_live_git_sloc_buckets.sql`
  - `api/drizzle/control/0027_live_git_sloc_prs.sql`
  - `api/drizzle/control/meta/_journal.json`
  - `api/src/services/cluster-mesh/live-sloc-*.ts`
  - `api/src/services/product/git-reads.ts`
  - `api/src/services/product/git-sloc*.ts`
  - `api/src/routes/namespaces/product-git.ts`
  - `api/src/services/mcp/product-git-schemas.ts`
  - `api/src/services/mcp/product-provider.ts`
  - `api/src/services/mcp/client-policy.ts`
  - `api/tests/unit/cli5-product-spec.test.ts`
  - `api/tests/unit/hosted-git-sloc-service.test.ts`
  - `api/tests/unit/live-sloc-*.test.ts`
  - `api/tests/api/hosted-git-sloc-*.test.ts`
  - `api/tests/api/product-mcp-sloc.test.ts`
  - `api/tests/api/product-mcp-provider.test.ts`
  - `api/tests/api/cluster-mesh-catalog.test.ts`
  - `ui/src/lib/git-sloc-client.ts`
  - `ui/src/lib/components/SlocPr*.svelte`
  - `ui/src/routes/+layout.svelte`
  - `ui/src/routes/workspaces/[id]/sloc/+page.svelte`
  - `ui/tests/git-live-sloc-ui-*.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [ ] Record reason, impact and rollback before touching any conditional or forbidden path.
  - [x] SLOC-CI-EX1 permits a read-only mount of `spec/CLI5_PRODUCT.md` in the CI API unit test command. The toolbox and production image builds stay independent of the spec. Remove the mount if the spec test moves out of the API unit suite.

## Feedback Loop
- [ ] Blocked on upstream `@sentropic/agent-stats-core@0.4.0` (`./sloc`, `monthStartIso`) and `@sentropic/engram-live@0.2.0-pre.2` (`mergedAt`, probe result) for SLOC-2a/2b/2d/2e/3c; continuing with all independent sentropic increments.

## AI Flaky tests
- [ ] None in scope (deterministic unit, API, SQLite, Postgres, and UI tests only).

## Orchestration Mode (AI-selected)
- [x] Single-branch atomic commits on `feat/gitlive-sloc`, PR targeting `main`.

## UAT Management (in orchestration context)
- [ ] Phase A hosted routes return honest `gl6_storage_pending`; UI renders pending banner and Phase B tests qualify storage directly.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Spec & Contract Probe (SLOC-0, SLOC-2s)**
  - [x] SLOC-0 D06-bis amendment in `spec/CLI5_PRODUCT.md` and unit test.
  - [x] SLOC-2s real `@sentropic/engram-live@0.2.0-pre.1` contract probe and fixture.
- [x] **Lot 2 — Storage Port & SQLite Companion Tables (SLOC-3a, SLOC-3b)**
  - [x] SLOC-3a `LiveSlocStorePort` preserving `LIVE_GENERATION_DESCRIPTOR_DIGEST`.
  - [x] SLOC-3b `LiveSqliteSlocStore` companion tables on `kernel.engine.db` with generation-pinned reads and `@sentropic/cluster-mesh` version bump.
- [x] **Lot 3 — Hosted HTTP & MCP Surfaces (SLOC-4a, SLOC-4b, SLOC-5)**
  - [x] SLOC-4a SLOC Zod input schemas and Phase A service.
  - [x] SLOC-4b Mount `/api/v1/git/v1/sloc/*` routes with `git:live:read` and `workspaceRef` pinning.
  - [x] SLOC-5 Register `git_live_sloc_*` MCP tools on `sentropic.product` and update route table.
- [x] **Lot 4 — Hosted GL6 Postgres Schema, Store & Rollup (SLOC-7a..7d)**
  - [x] SLOC-7a/7b Control schema and SQL migrations for `control.live_git_sloc_*`.
  - [x] SLOC-7c/7d `PostgresLiveSlocStore`, multi-repo rollup, and Phase B optional port hook.
- [x] **Lot 5 — UI SLOC View & Final Qualification (SLOC-8a, SLOC-8b)**
  - [x] SLOC-8a/8b `/workspaces/[id]/sloc` page, auth guard, PR table and detail drawer.
  - [x] Fix comments compatibility with cluster-mesh 0.32 and mount the D06-bis spec for CI API unit tests.
  - [ ] Qualify the updated head in CI.
