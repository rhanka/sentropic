# Feature: Create Pages comments through MCP

## Objective

- [ ] Let the signed-in page owner start AI-attributed page and element threads in a bounded batch.

## Scope / Guardrails

- [x] Work in tmp/pages-comment-create from origin/main.
- [x] Use Docker through Make and ENV last. Keep the PR in draft.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/server/v1/comments-create*.ts`
  - `packages/pages/server/v1/comments-tool.ts`
  - `packages/pages/server/v1/artifact-routes.ts`
  - `packages/pages/server/v1/reader.ts`
  - `packages/pages/server/v1/comments-authority.ts`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/server/comments/artifact-create*.ts`
  - `packages/pages/docs/mcp.md`
  - `packages/pages/tests/comments-mcp-create*.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/shell/svelte/src/selection/**`
  - `packages/pages/core/src/review/anchor.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [ ] Record reason, impact and rollback in Feedback Loop if needed.

## Feedback Loop

## AI Flaky tests

- [x] The feature requires no AI provider.

## Orchestration Mode (AI-selected)

- [x] Mono-branch, developed directly in the feature worktree.

## UAT Management (in orchestration context)

- [ ] Check a whole-page thread and an element pin in the reader.
- [ ] Check the AI label and refusal of a stale or ambiguous target.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the worktree and identify the reader, write path and package gates.
- [x] **Lot 1 — Creation and validation**
  - [x] Resolve exact, unique element references from the published HTML.
  - [x] Use the canonical audited write path and make retries safe.
  - [x] Register the scoped, bilingual MCP tool.
- [x] **Lot 2 — Documentation and tests**
  - [x] Document limits, target matching and replay in packages/pages/docs/mcp.md.
  - [x] Exercise refusals, replay and origin in comments-mcp-create.test.ts.
  - [x] Exercise release changes and partial batch recovery in comments-mcp-create-retry.test.ts.
  - [x] Check the positioned pin in comments-mcp-create.test.ts with the Pages browser fixture.
- [ ] **Lot 3 — Final validation**
  - [ ] Run Pages typecheck, lint and PostgreSQL/browser tests with dedicated test environments.
  - [ ] Open the draft PR and verify its CI state.
- [x] **Lot 4 — Declared reader anchors**
  - [x] Add explicit declared targets and report verification status in the creation tool.
  - [x] Exercise script-built targets and unmatched threads in the reader.
  - [x] Document declared targets and their response status in English and French.
