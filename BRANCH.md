# Feature: OAuth client switch-off proof (pages-mcp)

## Objective
- [ ] Prove switching off one public client works by normal narrowing re-registration only.
- [ ] Document the switch-off in the rotation runbook.

## Scope / Guardrails
- [ ] No product code, migration or dependency change.
- [ ] Scope limited to the test file, the runbook section and this file.
- [ ] Tests run only on `ENV=test-*` throwaway databases, never on `ENV=dev`.

## Branch Scope Boundaries (MANDATORY)
- [ ] **Allowed Paths (implementation scope)**:
  - [ ] `api/tests/api/auth/oauth-client-switch-off.test.ts`
  - [ ] `docs/oauth-client-rotation.md`
  - [ ] `BRANCH.md`
- [ ] **Forbidden Paths (must not change in this branch)**:
  - [ ] `Makefile`
  - [ ] `docker-compose*.yml`
  - [ ] `.cursor/rules/**`
  - [ ] `api/src/**`, `packages/**`, `api/drizzle/**` (no product code)
- [ ] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**: none.

## AI Flaky tests
- [ ] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [ ] No UAT: no user-facing change.

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Switch-off test and runbook**
  - [x] Read the former REPORT, its patches and REVIEW-opus, and trigger 0022 (lines 48-70).
  - [x] Write `oauth-client-switch-off.test.ts` (149 lines) using the real `registerOAuthClient`.
  - [x] Add the runbook section `Switch off one public client` (16 lines) before `Account approval`.
  - [x] Replace this `BRANCH.md` following `plan/BRANCH_TEMPLATE.md`, checkboxes only.
  - [x] Syntax/duplicate check with `parse-mesh-levels.mjs` in the worktree (0 errors).
  - [ ] Scoped run: `make test-api-endpoints SCOPE=tests/api/auth/oauth-client-switch-off.test.ts ENV=test-ci-api` (not run on this workstation).
  - [ ] Report `.tmp/mcp-any-cli/switch-off/REPORT-2.md`, ending with `DONE`.
  - [ ] Leave the files uncommitted in the worktree.
