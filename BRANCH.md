# Feature: Public pages in Sentropic Pages

## Objective
- [ ] The owner of a page opens it to everyone, without a Sentropic header, or closes it, with `artifacts_set_visibility` and one click in a browser.

## Scope / Guardrails
- [x] Scope limited to `packages/pages`, the Pages entry of `apps/instance` and one line of `api/Dockerfile`.
- [x] One migration: `packages/pages/server/v1/migrations/0010_public_pages.sql`.
- [x] Without `PAGES_PUBLIC_BASE`, nothing changes and the tool is not listed.
- [x] Make-only workflow, no direct Docker commands, `ENV=test-pages-public` as the last argument.
- [x] Development in the isolated worktree `tmp/pages-public` on branch `feat/pages-public`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/**`
  - [x] `packages/pages/tests/**`
  - [x] `packages/pages/docs/mcp.md`
  - [x] `apps/instance/uses/pages.ts`
  - [x] `api/Dockerfile`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths**: `scripts/ci/publish-image*.mjs`, so that a rerun of the failed jobs publishes the tested image.

## Feedback Loop
- [x] None.

## AI Flaky tests
- [x] Not applicable: no AI test.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: two builders, one package, one final test cycle.

## UAT Management (in orchestration context)
- [ ] After the preproduction release, open one page from an MCP client, read it without an account, then close it.

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Build**
  - [x] Migration, decision, option.
  - [x] Page of the click, and the page that confirms a deletion.
  - [x] The neutral page for a visitor without an account.
  - [x] `artifacts_set_visibility`, and `visibility` in the three read tools.
  - [x] An administrator closes a page, blocks or unblocks an account.
  - [x] The page of the click and the deletion page in French and English, with the result after the click.
- [ ] **Lot 2 — Final validation**
  - [ ] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/public-pages-visitor.test.ts tests/public-pages.test.ts" ENV=test-pages-public`
  - [ ] `make -f packages/pages/Makefile test-pages-db ENV=test-pages-public`
  - [ ] `make typecheck-pages lint-pages ENV=test-pages-public`
  - [ ] Merge after `feat/pages-mcp-invite`.
  - [ ] Pull request from this file, branch CI green, then removal of this file and merge.
