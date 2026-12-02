# Feature: cluster-mesh comments listings CA0a-CA0d — ROUND 2 (PR #1113 review findings)

## Objective
Address Muse Wonder Full REQUEST CHANGES on PR #1113 (`pr1113-wonder.md`):
finding 1 (index the by-thread predicate, migration + plan/witness),
finding 2 (installed-host qualification as a packed-tarball consumer),
finding 3 (CA1/CPa cross-page denial witness inside one owner scope).
PR body also records the finding-5 403 nuance and the finding-10 labels
binding condition for CP3. Keep the 0.28.0 bump alone. BRANCH.md is removed
again in the final merge-prep commit.

## Scope / Guardrails
- Scope limited to the three review findings on the CA0 diff, plus PR body text.
- Make-only workflow, no direct Docker commands. No Python. No secret.
- Work happens in worktree `tmp/ca0` (branch `feat/cm-comments-ca0-listings`);
  pull the remote head first (conductor merged `main` into it).
- Test lanes: `cluster-mesh-pg-test SCOPE=<spec>` for PG, `test-cluster-mesh`
  for the unit suite, `typecheck-cluster-mesh`, `lint-cluster-mesh`.
- `ENV=test-cluster-mesh` always last in make commands; never the dev env;
  never `make clean-all`. ≤150 lines (additions+deletions) per commit.
- Selective `git add`; add and commit separately; NO AI attribution trailers.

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
  - `packages/cluster-mesh/assets/storage/postgres/comments/**` (ROUND 2 amendment: review finding 1 mandates an index asset for the by-thread predicate)
  - `packages/cluster-mesh/tests/storage/generate-pg-manifest.mjs` (ROUND 2 amendment: manifest generator for the new asset)
  - `packages/cluster-mesh/tests/storage/installed-namespace.mjs` (ROUND 2 amendment: review finding 2 mandates the listings witness in the packed-tarball installed lane)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`

## Plan / Todo (lot-based)
- [ ] **Lot F1 — Finding 1: index the by-thread predicate**
  - [ ] RED: new `tests/comments-by-thread-index.spec.ts` fails (no index backs `links->>'threadId` within scope).
  - [ ] Add `assets/storage/postgres/comments/007-by-thread.sql` (`comments_by_thread` on `(scope_key, (links->>'threadId'))`), register it via `generate-pg-manifest.mjs`, add `comments-by-thread-1` to `schemaVersions`, extend the 0.28.0 CHANGELOG bullet.
  - [ ] GREEN: witness proves `pg_indexes` carries the index and `EXPLAIN` uses an Index Scan on the by-thread predicate shape.
  - [ ] Lot gate: PG `cluster-mesh-pg-test SCOPE=comments-by-thread-index.spec.ts`, plus `comments-queries.spec.ts` (by-thread regression).
- [ ] **Lot F3 — Finding 3: cross-page denial witness (CA1/CPa)**
  - [ ] RED run first: new `tests/comments-list-cross-page.spec.ts` with a differentiated capability stub (read on page A, denied on page B, one owner scope). Code is already correct per the review, so the run is expected to pass: the lot's value is the witness.
  - [ ] Assert: listing page A returns its thread, listing page B is 403 with no header; thread comments of A list, of B are 403; unknown thread is 404.
  - [ ] Lot gate: PG `cluster-mesh-pg-test SCOPE=comments-list-cross-page.spec.ts`.
- [ ] **Lot F2 — Finding 2: packed-tarball consumer witness**
  - [ ] Extend `qualifyInstalledNamespace` in `tests/storage/installed-namespace.mjs`: seed thread+comment through the installed copy and exercise `services.listByResource` / `services.listThreadComments` plus the namespace HTTP listing routes. The lane's resolve hook already forbids checkout-source resolution, so this is a real packed-tarball consumer.
  - [ ] Lot gate: `node --check` locally; full proof is CI's `comments installed` lane on the pushed head.
- [ ] **Lot F4 — PR body, push, CI, merge prep**
  - [ ] Update the PR #1113 body: CA0 contract addition (two module listings + one registered query), O5/O6 answers, finding-10 labels binding condition, finding-5 403-on-malformed-target nuance.
  - [ ] Push; wait in the foreground for fully green CI; do NOT merge.
  - [ ] Final merge-prep commit removes BRANCH.md. No `TEMPORARY (CA0)` markers anywhere; the CAF deletion-count note stays in the PR body only.
