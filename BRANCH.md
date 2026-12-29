# Feature: Give the right to comment through the MCP of Pages

## Objective
- [x] The page owner gives, changes and takes away the right to comment with `artifacts_set_access`; `artifacts_list_access` shows the role.

## Scope / Guardrails
- [x] Scope limited to the Pages server, its tests and `packages/pages/docs/mcp.md`.
- [x] No migration, no npm publication, no new secret.
- [x] Make-only workflow, no direct Docker commands, `ENV=test-mcp-access` as the last argument.
- [x] Development in the isolated worktree `tmp/mcp-access` on branch `feat/pages-mcp-comment-right`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/**`
  - [x] `packages/pages/tests/**`
  - [x] `packages/pages/docs/mcp.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `packages/artifacts/**`
- [x] **Conditional Paths**: none, no exception.

## Feedback Loop
- [x] None.

## AI Flaky tests
- [x] Not applicable: no AI test.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one small change in one package.

## UAT Management (in orchestration context)
- [ ] After the preproduction release, one real call from each client (Claude, Codex, Vibe, agy).

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Build**
  - [x] Role of each person in the answers of both tools.
  - [ ] `grant=comment` and back to `grant=read`.
  - [ ] Section "Access to a page" in `docs/mcp.md`.
- [ ] **Lot 2 — Final validation**
  - [ ] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/mcp-access-role.test.ts" ENV=test-mcp-access`
  - [ ] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/artifact-sharing-reader.test.ts tests/mcp-oauth.test.ts tests/artifact-routes.test.ts tests/v0-import.test.ts" ENV=test-mcp-access`
  - [ ] `make typecheck-pages lint-pages ENV=test-mcp-access`
  - [ ] Pull request from this file, branch CI green, then removal of this file and merge.
