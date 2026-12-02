# Feature: cluster-mesh comments listings CA0a-CA0d

## Objective
Ship CA0a-CA0d: two authorized module listings over registered queries (by-resource, new by-thread) with routes, installed-host qualification, released as cluster-mesh 0.28.0.

## Scope / Guardrails
- Scope limited to cluster-mesh comments listings, one registered query, version bump.
- One migration max in `api/drizzle/*.sql` (if applicable).
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/top-ai-ideas-fullstack` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development must happen in isolated worktree `tmp/ca0` (even for one active branch).
- Automated test campaigns must run on dedicated environments (`ENV=test` / `ENV=e2e`), never on root `dev`.
- UAT qualification branch/worktree must be commit-identical to the branch under qualification (same HEAD SHA; no extra commits before sign-off). If subtree/sync is used, record source and target SHAs in `BRANCH.md`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/src/comments/**`
  - `packages/cluster-mesh/src/hono/comments-router.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/comments-*.spec.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `package-lock.json`
  - `api/package-lock.json`
  - `docs/comments-annotations/contract/storage-module-v1.json`
  - `docs/comments-annotations/contract/storage-compatibility.md`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- None yet.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: One linear lot sequence CA0a-CA0d on one branch, one PR, one CI cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI changes in this branch, no UAT. Qualification is installed-host tests (CA0d).

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/subagents.md`.
  - [x] Create worktree `tmp/ca0` on `feat/cm-comments-ca0-listings` from `origin/main` (`f3becf100d77`).
  - [x] Verify branch with `git branch --show-current`.
  - [x] Write `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.
  - [x] Read spec `CP-ACCEL.md` r2, review `REVIEW-cp-accel-r2-wonder.md`, literals `SIGNATURE-CP0-L1-L4.md`, open points `CP0-pages-comments-note.md` §10.
  - [ ] Confirm test lanes: `cluster-mesh-pg-test SCOPE=comments-` for PG, `test-cluster-mesh SCOPE=` for unit.
  - [ ] Confirm environment mapping: `ENV=test-cluster-mesh`, PG stack `cm-storage-test-cluster-mesh`.
  - [ ] Confirm scope and guardrails.
- [x] **Lot 1 — CA0a service and route for threads and annotations of a target**
  - [x] RED: new `tests/comments-list-by-resource.spec.ts` fails (no service, no route).
  - [x] Add `executeCommentsListByResource` in `src/comments/read-command.ts`: authorize `read` on target, run registered `by-resource` query, one authorized read per chain, return module records.
  - [x] Expose `listByResource` in `src/comments/command-services.ts`, register `comments.listByResource` in `src/comments/postgres.ts`.
  - [x] Route `GET /threads/by-resource` in `src/hono/comments-router.ts`.
  - [x] Witness: two bare threads on target A and one on target B, listing A returns exactly two; principal without `read` gets 403 and no header.
  - [ ] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-cluster-mesh`
    - [ ] **API tests**: none (package branch, no api/ changes)
    - [ ] **UI tests (TypeScript only)**: none (no ui/ changes)
    - [ ] **E2E tests**: none (no e2e/ changes)
    - [x] Package gate: `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/comments-list-by-resource.spec.ts ENV=test-cluster-mesh`
- [x] **Lot 2 — CA0b fourth registered query for comment chains of one thread**
  - [x] RED: extend query spec, `by-thread` unknown.
  - [x] Add `by-thread` to `src/comments/postgres-queries.ts` (filter on header links `threadId`), register in `src/comments/postgres.ts` queries map and descriptor `queryNames`, document in `docs/comments-annotations/contract/storage-module-v1.json`.
  - [x] Witness: thread A with three comments returns three headers, thread B none; queries check nothing (headers without capability).
  - [x] Lot gate: same package gate with `SCOPE=tests/comments-queries.spec.ts`
- [x] **Lot 3 — CA0c service and route for comment chains of one thread**
  - [x] RED: new `tests/comments-list-thread-comments.spec.ts` fails.
  - [x] Add `executeCommentsListThreadComments` in `src/comments/read-command.ts`, expose in `command-services.ts`, register `comments.listThreadComments` in `postgres.ts`.
  - [x] Route `GET /threads/:id/comments` in `src/hono/comments-router.ts`.
  - [x] Witness: three comments of thread A listed, none of B; 403 without `read`; 404 on unknown thread.
  - [x] Lot gate: same package gate with `SCOPE=tests/comments-list-thread-comments.spec.ts`
- [x] **Lot 4 — CA0d installed-host qualification**
  - [x] RED: new `tests/comments-listings-installed.spec.ts` fails outside the composed path.
  - [x] Qualify both listings through the namespace composition (`createCanonicalCommentsNamespaceModule` + plugin) and through the module context (Pages mount pattern: bare router `withContext` covered by Lots 1/3, services-direct here).
  - [x] Harden per-chain skip: availability pre-check, assert without revalidate, manual revalidation of included chains; barrier test proves tombstoned chains are skipped, not leaked.
  - [x] Fold in CA0b pin fallout found by qualification: boundary spec query list, `storage-compatibility.md` §4.2–§4.3.
  - [x] Verify zero `TEMPORARY (CA0)` markers (CAF not built; LLp deletion count stays untouched).
  - [x] Lot gate: same package gate with `SCOPE=tests/comments-listings-installed.spec.ts`
- [ ] **Lot 5 — Version bump 0.28.0 + final validation + PR**
  - [x] Bump `packages/cluster-mesh/package.json` to 0.28.0, `CHANGELOG.md`, root and api lockfiles, packaging fixtures, catalog/registry refs (mirror 0.27.0 release commit).
  - [x] Verify new version strictly greater than `npm view @sentropic/cluster-mesh version` (registry: 0.27.2).
  - [ ] Final gates: `make typecheck-cluster-mesh ENV=test-cluster-mesh`, full `make test-cluster-mesh ENV=test-cluster-mesh`, PG `cluster-mesh-pg-test SCOPE=comments- ENV=test-cluster-mesh`.
  - [ ] Final gate step 1: create PR with `BRANCH.md` text as body (contract addition: two module listings + one registered query, O5/O6 answers).
  - [ ] Final gate step 2: run/verify branch CI green.
  - [ ] Final gate step 3: commit removal of `BRANCH.md`, push, do NOT merge.
