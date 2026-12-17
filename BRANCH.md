# Feature: CLI5-2 hosted Git Live declarations and status

## Objective
- [x] Use CLI5-1 and the existing registration and code workspace authorities for interfaces 4 and 5.

## Scope / Guardrails
- [x] Use tmp/clones/cli5-2 with API_PORT=9301 UI_PORT=5501 MAILDEV_UI_PORT=1301 ENV=test-cli5-2.
- [x] Keep Engram indexing, artifact and memory contracts and all other product commands outside this change.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/tests/packaging/**`
  - `packages/cluster-mesh/tests/storage/installed-siblings.mjs`
  - `api/src/app.ts`
  - `api/tests/api/cluster-mesh-catalog.test.ts`
  - `api/src/routes/namespaces/product*.ts`
  - `api/src/routes/namespaces/code-git-ports.ts`
  - `api/src/routes/namespaces/mcp.ts`
  - `api/src/services/product/**`
  - `api/src/services/cluster-mesh/live-declarations.ts`
  - `api/src/services/mcp/product*.ts`
  - `api/src/services/mcp/registry-dispatch.ts`
  - `api/tests/api/product-*.test.ts`
  - `api/tests/api/hosted-git-*.test.ts`
  - `spec/CLI5_PRODUCT.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] Record reason, impact and rollback before expanding scope.

## Feedback Loop
- [x] BRCLI52-EX5 accepts the upstream packaging correction in #1224 after the lazy consumer failed against contracts 0.3.1. Reverting that merge restores the older fixture and checks.
- [x] BRCLI52-EX4 integrates updated #1241 authority and publishing instructions. Retain its catalog access check and remove the duplicate projection filter. Revert the merge to restore the earlier baseline.
- [x] BRCLI52-EX3 covers the mounted catalog regression. CLI5-1 now enforces the artifact-only catalog. Extend its compiled plan assertion and invocation denials to the five Git tools. Revert those expectations if the tools are removed.
- [x] BRCLI52-EX2 accepts only the inherited GL4 rollup in #1224. Reverting that merge removes the storage dependency changes.
- [x] BRCLI52-EX1 applied only to the requested upstream merge of #1224. Revert that merge to remove its storage and lockfile changes.
- [x] Verify GL4 and CLI5-1 on the branch and restore the feature scope.
- [x] Keep Git Live operations outside artifact catalog discovery and model selection.
- [x] Verify the same provider boundary in actual chat turns with the upstream CLI5-1 test.
- [x] Restrict the mounted artifact projection to the provider served by its transport.
- [x] Requalify against CLI5-1 5ddd8e6f1 and restore feature scope. All 218 tests across 26 files passed.
- [ ] Restore scope after integrating #1224 packaging qualification.
- [ ] Verify GL4, #1224 and #1241 ancestry on main before final qualification.

## AI Flaky tests
- [x] No AI integrations required.

## Orchestration Mode (AI-selected)
- [x] Mono-branch with upstream merges only.

## Plan / Todo (lot-based)
- [x] Lot 0 — Verify the assigned clone and branch with harness and integrate the assigned heads.
- [x] Lot 1 — Capture failing mounted routes in hosted-git-declare-and-status-freshness.test.ts.
  - [x] Pin disabled gates, malformed requests, binding touches and purge acknowledgements.
  - [x] Exercise delegated changes across two code workspaces and protect unbound identities.
  - [x] Test PostgreSQL withdrawal races in hosted-git-store.test.ts.
  - [x] Check the typed conflict on the losing PostgreSQL writer.
  - [x] Prove pre-pagination filters and deterministic timestamp ties.
  - [x] Verify authenticated cursor round trips, replay rejection and status selectors.
  - [x] Test tool registration, policy and dispatch in product-mcp-provider.test.ts and product-dispatch.test.ts.
- [x] Lot 2 — Enforce withdrawal CAS and return persisted timestamps.
  - [x] Filter eligible declarations before keyset pagination.
- [x] Lot 3 — Enforce strict declaration and status schemas.
  - [x] Reuse workspace authority and enforce current viewer access.
  - [x] Validate owner, previous and next bindings and mutation outcomes.
  - [x] Project safe listing and status with authenticated cursors.
  - [x] Mount authenticated HTTP routes.
- [x] Lot 4 — Publish closed MCP schemas.
  - [x] Route all five tools through the product provider.
  - [x] Verify cross-principal and tenant restrictions and full lifecycle.
- [x] Lot 5 — Document operator settings and status limits in spec/CLI5_PRODUCT.md.
  - [x] Run product-naming.test.ts, product suites, typecheck and lint.
  - [x] Verify API and MCP behavior on the integrated branch. No UI or extension changes.
  - [x] Push and open PR #1251 against main.
  - [ ] Follow CI and address review findings. Leave merge to the conductor.
