# Feature: Pages MCP simple cycle (confirmation page, tool recipe, truthful schemas)

## Objective
- [ ] A person can judge a page deletion in French or English before confirming it.
- [ ] A model learns the simple cycle create, publish, edit, revert, delete from `initialize` and `docs/mcp.md`.
- [ ] `tools/list` requires `expectedCurrentReleaseId` where the executor requires it, and the lost-answer retry is proven with the same key.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/mesh-levels` on branch `feat/pages-mcp-simple`, on top of the comment follow merge.
- [x] No migration, no new secret, no new dependency, no package version change (`@sentropic/pages` is private).
- [x] Frozen shared tool definitions in `packages/artifacts/src/mcp-core.ts` untouched; every adjustment stays Pages-local.
- [x] Make-only workflow, no direct Docker commands. Root workspace left untouched; tests run in CI on dedicated environments, never `ENV=dev`.
- [x] Code, tests and docs in English; the confirmation page in French and English, French by default.
- [x] `tmp/conductor-perf` and `tmp/capture` are never touched.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/v1/artifact-routes.ts`
  - [x] `packages/pages/tests/artifact-routes.test.ts`
  - [x] `packages/pages/tests/mcp-oauth.test.ts`
  - [x] `packages/pages/tests/artifacts-host.test.ts`
  - [x] `packages/pages/docs/mcp.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `tmp/conductor-perf/**`
  - [x] `tmp/capture/**`
  - [x] `packages/artifacts/src/mcp-core.ts`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql` (max 1 file)
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - [x] Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] No `BRxx-EXn` exception: every touched path is listed in Allowed Paths.

## AI Flaky tests
- [x] Acceptance rule: accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- [x] Rationale: three small server commits on one branch, one test cycle at the end.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, the review and the confirmation route code.
  - [x] Confirm worktree `tmp/mesh-levels` on branch `feat/pages-mcp-simple`, clean, on top of the comment follow merge.
  - [x] Confirm scope and guardrails.
- [x] **Lot 1 — Human confirmation page**
  - [x] FR/EN page from `Accept-Language` (FR default): escaped linked page title, what is lost (comments included), minutes left, current version, signed-in confirmation only, way back to `/`.
  - [x] `Cache-Control: no-store` and `Referrer-Policy: same-origin`; browser navigations get question/allowed/gone/sign-in pages, fetch clients keep 204 and JSON codes; Origin and Sec-Fetch-Site checks unchanged.
  - [x] Tests in `packages/pages/tests/artifact-routes.test.ts`, real click included.
- [x] **Lot 2 — Recipe where the model reads it**
  - [x] `instructions` of the `initialize` result with the full simple cycle; the user alone approves a deletion, never the model.
  - [x] Same worked cycle in `packages/pages/docs/mcp.md`.
  - [x] Test on the `initialize` instructions.
- [x] **Lot 3 — Truthful schemas, same-key retry**
  - [x] Pages-local `required` lists of `artifacts_publish`, `artifacts_delete`, `artifacts_revert` in `tools/list`; owner told that claude.ai drops "Always allow" once for these four tools (the three schemas plus the `artifacts_ensure` description).
  - [x] Delete double bound to the first key; retry with the same key; a different key with that reference gets `confirmation_invalid` (403, no new link).
  - [x] Real-database proof in `packages/pages/tests/artifacts-host.test.ts`: same key, same reference; another key refused.
- [ ] **Lot N — Final validation**
  - [ ] Typecheck and lint (`make typecheck-pages`, `make lint-pages`).
  - [ ] `make scope-check` clean against this file.
  - [ ] `make test-pages ENV=test-pages-mcp-simple` green in CI.
  - [ ] Independent review of the branch.
  - [ ] CI green before merge.
