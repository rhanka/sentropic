# Feature: My connections

## Objective
- Let the signed-in person review and disconnect their assistant agreements on the IdP.

## Scope / Guardrails
- [x] Use the remote-attach worktree and stack on feat/open-assistants.
- [x] Keep the existing database schema and use hosted CI for tests.
- [x] Check npm before choosing package versions.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/auth-hono/src/**`
  - `packages/auth-hono/tests/**`
  - `packages/auth-ui/src/**`
  - `packages/auth-ui/package.json`
  - `packages/auth-ui/tests/**`
  - `apps/auth-idp/web/src/**`
  - `apps/auth-idp/smoke/**`
  - `api/src/routes/namespaces/oauth*.ts`
  - `api/src/services/auth/**`
  - `api/tests/api/auth/oauth-assistants.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
  - `api/drizzle/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Feedback Loop

## AI Flaky tests

## Orchestration Mode (AI-selected)
- [x] Mono-branch feature with one qualification cycle.

## UAT Management (in orchestration context)
- [ ] Check French and English on the standalone IdP at 390 px.
- [ ] Sign in, inspect the agreement, cancel a cut, confirm a cut and authorize again.

## Plan / Todo (lot-based)
- [ ] Lot 1 — List and disconnect agreements under the IdP session.
  - [x] Add the same-origin endpoints and transaction-bound adapter.
  - [ ] Verify person and product isolation, typed clients and renewals in `api/tests/api/auth/oauth-assistants.test.ts`.
- [ ] Lot 2 — Add the bilingual screen and links.
  - [x] Use the existing design system and localized permission descriptions.
  - [ ] Exercise the list, confirmation and empty state at 390 px in `apps/auth-idp/smoke/auth-words-screens.ts`.
- [ ] Lot 3 — Open the stacked draft and qualify the four affected surfaces in CI.
