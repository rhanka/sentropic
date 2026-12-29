# Feature: Invite a person by address through the MCP of Pages

## Objective
- [x] The page owner invites a complete address with `artifacts_invite`, cancels with `artifacts_cancel_invitation`, and sees the invitations in `artifacts_list_access`.

## Scope / Guardrails
- [x] Scope limited to `packages/pages`: server, two shell files, tests, `docs/mcp.md`.
- [x] No mail, no "allow" screen, no change in Auth, no migration, no npm publication, no new secret.
- [x] The Share window shows the same things as before.
- [x] Make-only workflow, no direct Docker commands, `ENV=test-mcp-invite` as the last argument.
- [x] Development in the isolated worktree `tmp/mcp-access` on branch `feat/pages-mcp-invite`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/**`
  - [x] `packages/pages/core/src/ports/pages.ts`
  - [x] `packages/pages/shell/svelte/src/api.ts`
  - [x] `packages/pages/shell/svelte/src/locale.ts`
  - [x] `packages/pages/tests/**`
  - [x] `packages/pages/docs/mcp.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `packages/pages/shell/svelte/src/Sharing.svelte`
- [x] **Conditional Paths**: none, no exception.

## Feedback Loop
- [x] None.

## AI Flaky tests
- [x] Not applicable: no AI test.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one change in one package.

## UAT Management (in orchestration context)
- [ ] After the preproduction release, one real invitation from an MCP client, then its cancellation.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Build**
  - [x] One function gives access by address, and a second call moves the role.
  - [x] `registered`, hourly count of each address, no search by a part of an address.
  - [x] The two tools, and `invitations` in `artifacts_list_access`.
  - [x] Pages opens in the language of the browser.
- [ ] **Lot 2 — Final validation**
  - [ ] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/mcp-invite.test.ts" ENV=test-mcp-invite`
  - [ ] `make -f packages/pages/Makefile test-pages-db ENV=test-mcp-invite`
  - [ ] `make typecheck-pages lint-pages ENV=test-mcp-invite`
  - [ ] Merge after `feat/pages-refused-server`.
  - [ ] Pull request from this file, branch CI green, then removal of this file and merge.
