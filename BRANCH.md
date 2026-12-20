# feat(git-live): permanent SLOC series per PR, day, week and month

## Objective
- [ ] Implement sentropic-side permanent Git Live SLOC increments (DESIGN-r4) on top of PR #1251 without duplicating `@sentropic/agent-stats-core/sloc` rules.

## Scope / Guardrails
- [x] Ports: `API_PORT=9621 UI_PORT=5921 MAILDEV_UI_PORT=1621 ENV=test-gitlive-sloc`.
- [x] Make-only workflow with `DOCKER_CONTEXT=kiri`, atomic commits under 150 lines, no attribution trailers.
- [x] Do not duplicate `@sentropic/agent-stats-core/sloc` rules; report missing upstream exports cleanly.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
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
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/engram-live-contract-probe.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `package-lock.json`
  - `api/src/db/live-sloc-schema.ts`
  - `api/src/db/control-schema.ts`
  - `api/drizzle/control/0026_live_git_sloc_buckets.sql`
  - `api/drizzle/control/0027_live_git_sloc_prs.sql`
  - `api/drizzle/control/0028_live_git_sloc_generations.sql`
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
  - `api/tests/api/live-sloc-migrations-ddl.test.ts`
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
  - `api/drizzle/*.sql` (max 1 file per branch unless excepted)
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback before touching any conditional or forbidden path.
  - [x] SLOC-CI-EX1 permits a read-only mount of `spec/CLI5_PRODUCT.md` in the CI API unit test command. Reason: `cli5-product-spec.test.ts` reads the spec, which is not copied into the CI sentropic-api-tools image. Impact: CI-only mount, no production image change. Rollback: remove the `--volume` flag from the `test-api-%` target in `Makefile`; the toolbox and production image builds stay independent of the spec. Mirrored here per template.
  - [x] SLOC-DB-EX2 permits three control migrations (`0026`, `0027`, `0028`) instead of one. Reason: the SLOC storage contract separates commits/buckets/watermarks (`0026`), PRs (`0027`), and the generation write-sequence table (`0028`, added by the Helium cross-review fix round so generation ordering never relies on lexicographic random ids). Impact: three additive, idempotent `CREATE TABLE IF NOT EXISTS` migrations in the `control` schema, no cross-namespace FKs. Rollback: drop the three `control.live_git_sloc_*` tables; no other schema depends on them.

## Feedback Loop
- [x] `blocked` (upstream, verified 2026-12-19): SLOC computation projectors (SLOC-2a/2b/2d/2e/3c) require `@sentropic/agent-stats-core@0.4.0` with the `./sloc` subpath export (`SLOC_RULES_VERSION`, `classifySlocPath`, `monthStartIso`, `Granularity='month'`) — latest published is `0.2.0` and the `rhanka/agent-stats` main line (0.3.0) has no `sloc.ts`; and `@sentropic/engram-live@0.2.0-pre.2` with `PullRequestObservationFactDto.mergedAt` — latest published is `0.2.0-pre.1` and the SLOC-2s probe fixture records `hasMergedAtField: false, sloc2c1Required: true`. Per the design's single-rule-source rule these rules are NOT duplicated in sentropic; the conductor must arrange the upstream releases (agent-stats `packages/core/src/sloc.ts` + `exports["./sloc"]` + `aggregations.ts` month granularity, engram `mergedAt` on the PR observation DTO + codec).
- [x] `acknowledge` (Helium cross-review fix round, 2026-12-19): findings 1-6 closed in this PR — PR dedup partitioned by (repo_owner, repo_name, pr_number) ordered by write sequence; idempotent upserts on all SLOC writes; window/from/to honoured in `readSummary` and the service; strict calendar date validation (no `Date.parse` rollover); Drizzle index direction aligned with the SQL migration (`updated_at DESC, pr_number ASC`); generation ordering via the `live_git_sloc_generations` write-sequence table instead of lexicographic id comparison. Scope gap (computation + `slocStore` wiring) remains blocked on the upstream exports above: the Phase A `gl6_storage_pending` fail-closed contract stays in place until then, per DESIGN-r4 §4.3.

## AI Flaky tests
- [x] None in scope (deterministic unit, API, SQLite, Postgres, and UI tests only).
- [ ] External flake observed on PR #1282 CI: `validate-local-scheduler` (`systemd-ci-suite.mjs:147`, `undefined !== 'interrupted'`) — unrelated to this branch, reported not fixed.

## Orchestration Mode (AI-selected)
- [x] Single-branch atomic commits on `feat/gitlive-sloc`, PR targeting `main`.

## UAT Management (in orchestration context)
- [x] Phase A hosted routes return honest `gl6_storage_pending`; UI renders pending banner and Phase B tests qualify storage directly.
- [ ] UAT checkpoint: owner validates the `/workspaces/[id]/sloc` pending banner and PR table on the integrated branch before merge (commit-identical head).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `plan/BRANCH_TEMPLATE.md` and the DESIGN-r4 spec.
  - [x] Isolated clone `tmp/clones/cli5-2` on `feat/gitlive-sloc`; ports `API_PORT=9621 UI_PORT=5921 MAILDEV_UI_PORT=1621 ENV=test-gitlive-sloc`.
  - [x] Scope boundaries declared above with SLOC-CI-EX1 and SLOC-DB-EX2 exceptions.
- [x] **Lot 1 — Spec & Contract Probe (SLOC-0, SLOC-2s)**
  - [x] SLOC-0 D06-bis amendment in `spec/CLI5_PRODUCT.md` and unit test.
  - [x] SLOC-2s real `@sentropic/engram-live@0.2.0-pre.1` contract probe and fixture.
  - [x] Lot gate: spec unit test + probe spec green.
- [x] **Lot 2 — Storage Port & SQLite Companion Tables (SLOC-3a, SLOC-3b)**
  - [x] SLOC-3a `LiveSlocStorePort` preserving `LIVE_GENERATION_DESCRIPTOR_DIGEST`.
  - [x] SLOC-3b `LiveSqliteSlocStore` companion tables on `kernel.engine.db` with generation-pinned reads and `@sentropic/cluster-mesh` version bump.
  - [x] Lot gate: `tests/live-sloc-*.spec.ts` green (11 tests).
- [x] **Lot 3 — Hosted HTTP & MCP Surfaces (SLOC-4a, SLOC-4b, SLOC-5)**
  - [x] SLOC-4a SLOC Zod input schemas and Phase A service.
  - [x] SLOC-4b Mount `/api/v1/git/v1/sloc/*` routes with `git:live:read` and `workspaceRef` pinning.
  - [x] SLOC-5 Register `git_live_sloc_*` MCP tools on `sentropic.product` and update route table.
  - [x] Lot gate: hosted service, route and MCP test files green.
- [x] **Lot 4 — Hosted GL6 Postgres Schema, Store & Rollup (SLOC-7a..7d)**
  - [x] SLOC-7a/7b Control schema and SQL migrations for `control.live_git_sloc_*`.
  - [x] SLOC-7c/7d `PostgresLiveSlocStore`, multi-repo rollup, and Phase B optional port hook.
  - [x] Lot gate: PG store and multi-repo test files green.
- [x] **Lot 5 — UI SLOC View & Final Qualification (SLOC-8a, SLOC-8b)**
  - [x] SLOC-8a/8b `/workspaces/[id]/sloc` page, auth guard, PR table and detail drawer.
  - [x] Fix comments compatibility with cluster-mesh 0.32 and mount the D06-bis spec for CI API unit tests.
  - [x] Lot gate: UI test files green.
- [x] **Lot 6 — Helium cross-review fix round (2026-12-19)**
  - [x] Finding 1: PR dedup on `head_oid` change (both stores partition by repo+pr only, latest write sequence wins).
  - [x] Finding 2: idempotent upserts on commits/buckets/prs writes (both stores).
  - [x] Finding 3: `from`/`to` honoured in `readSummary`; `window` mapped to a UTC day range; declaration listing paginates fully instead of one capped page; `100_000` caps replaced by keyset pagination loops.
  - [x] Finding 4: strict calendar date validation (round-trip, no rollover).
  - [x] Finding 5: Drizzle `live_git_sloc_prs_state_idx` direction aligned with migration 0027; DDL-executing migration test added.
  - [x] Finding 6: generation write-sequence table (`cm_live_sloc_generations` / `control.live_git_sloc_generations`, migration 0028); all window and ordering comparisons use the sequence.
  - [x] Fix round 2 (2026-12-20): normalize date-only `from`/`to` bounds in `readPrs` (exclusive next-day UTC upper bound for `to`, UTC midnight for `from`) across SQLite and Postgres; add `updated_at DESC, head_oid DESC` tiebreaker in `readPrs` and `readPrDetail`; serialize Postgres `generationSeq` allocation with `pg_advisory_xact_lock(hashtextextended(...))`.
  - [x] Re-version (2026-12-20): merged `origin/main` (PR `#1296` = `@sentropic/cluster-mesh@0.33.0`) and bumped `@sentropic/cluster-mesh` to `0.35.0` (skipping `0.33.1` claimed by `#1292` and `0.34.0` claimed by `#1293`); widened `comments.range` to `>=0.21.0 <0.36.0`, updated `host-entry.ts`, `registry.spec.ts`, selected packaging fixture, and regenerated root and API lockfiles via `make lock-root` / `make lock-api`.
  - [ ] Lot gate: qualify the updated head in CI (all jobs green except external flakes).
- [ ] **Lot 7 — SLOC computation projectors (BLOCKED upstream)**
  - [ ] SLOC-2a/2b/2d/2e/3c: per-commit projector, default-branch rollup, 3-tier per-PR projector, merged_prs basis, generation sync — blocked on `@sentropic/agent-stats-core@0.4.0` (`./sloc`) and `@sentropic/engram-live@0.2.0-pre.2` (`mergedAt`), see Feedback Loop. Not duplicated in sentropic per the single-rule-source rule.
