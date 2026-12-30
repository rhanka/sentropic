# Feature: Public pages in Sentropic Pages

## Objective
- [ ] The owner of a page opens it to everyone, without a Sentropic header, or closes it, with `artifacts_set_visibility` and one click in a browser.

## Scope / Guardrails
- [x] Scope limited to Pages and its instance and joint configuration.
- [x] One migration, `packages/pages/server/v1/migrations/0010_public_pages.sql`, applied by a step of the release and never by the server.
- [x] Without `PAGES_PUBLIC_BASE`, nothing changes and the tool is not listed.
- [x] Make-only workflow, no direct Docker commands, `ENV=test-pages-public` as the last argument.
- [x] A second migration, `0011_public_checks.sql`, stores the answer of the check, applied by the same step of the release.
- [x] Development in the isolated worktree `tmp/mesh-levels` on branch `feat/pages-public-checks`, with `feat/pages-public-domain` and `feat/pages-nginx` joined.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/**`
  - [x] `packages/pages/shell/svelte/host.ts`
  - [x] `packages/pages/tests/**`
  - [x] `packages/pages/docs/mcp.md`
  - [x] `packages/pages/deploy/db.md`
  - [x] `apps/instance/uses/pages.ts`
  - [x] `apps/instance/deploy/**`
  - [x] `apps/instance/examples/**`
  - [x] `apps/instance/instance.test.ts`
  - [x] `apps/joint/src/config.ts`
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
- [ ] Before the first release: `sentropic-apps` accepts the Job `pages-migration`, and its Role may read and delete it.
- [ ] After the preproduction release, open one page from an MCP client, read it without an account, then close it.

## Plan / Todo (lot-based)
- [ ] **Separate public domain**
  - [x] A8. Separate public hosts, canonical redirects and cookie-free reading.
  - [x] A15. A refused page offers a way back, and the address without a parameter shows the present state.
  - [x] A9. Reporting and shared public 404.
  - [x] A10. Preproduction configuration, rendering and operator handoff.
  - [x] A14. Production example in the final patch.
- [ ] **Automatic check before a page opens**
  - [x] Rules, scanner, stored answers, periodic work, administrator decisions, plain pages and the JSON answers of the sharing window.
  - [ ] Account limits and suspension stay off here: `protection.accounts` is not provided.
- [ ] **Lot 1 — Build**
  - [x] Migration, decision, option.
  - [x] Page of the click, and the page that confirms a deletion.
  - [x] The neutral page for a visitor without an account.
  - [x] `artifacts_set_visibility`, and `visibility` in the three read tools.
  - [x] An administrator closes a page, blocks or unblocks an account.
  - [x] The page of the click and the deletion page in French and English, with the result after the click.
  - [x] The step of the release: the Job `pages-migration`, its check with the login of the server, and the option in preproduction.
  - [x] Without the table, the server starts, logs one line and keeps public pages closed.
- [ ] **Lot 2 — Final validation**
  - [ ] `make test-instance ENV=test-pages-public`
  - [ ] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/public-pages-deploy.test.ts tests/public-pages-migration.test.ts" ENV=test-pages-public`
  - [ ] `make -f packages/pages/Makefile test-pages-db ENV=test-pages-public`
  - [ ] `make typecheck-pages lint-pages ENV=test-pages-public`
  - [ ] Merge after `feat/pages-mcp-invite`.
  - [ ] Pull request from this file, branch CI green, then removal of this file and merge.
