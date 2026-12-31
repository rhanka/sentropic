# Feature: Sign-in for invited persons and command-line agents

## Objective
- [ ] Prove that one public client can be switched off by a normal registration.
- [ ] Bound Auth calls with limits shared by every caller.
- [ ] Say each access in plain words on the consent screen.
- [ ] Let any command-line agent sign in to the Pages MCP server.

## Scope / Guardrails
- [x] No migration and no new dependency.
- [x] Make-only workflow, no direct Docker commands, `ENV=<env>` last in every command.
- [x] Work in an isolated worktree, never in the root workspace.
- [ ] Tests run only on `ENV=test-*` databases, never on `ENV=dev`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `api/package-lock.json`
  - [x] `api/src/config/env.ts`
  - [x] `api/src/middleware/auth-rate-limiters.ts`
  - [x] `api/src/routes/auth/oauth.ts`
  - [x] `packages/auth-ui/src/types.ts`
  - [x] `packages/auth-ui/tests/login-screen.test.ts`
  - [x] `packages/auth-ui/tests/oauth-consent-rendering.test.ts`
  - [x] `packages/auth-ui/tests/oauth-consent.test.ts`
  - [x] `packages/auth-ui/tests/transport-fetch.test.ts`
  - [x] `packages/pages/server/adapters/oidc.ts`
  - [x] `packages/pages/tests/artifact-sharing-reader.test.ts`
  - [x] `packages/pages/tests/v0-oidc.test.ts`
  - [x] `spec/SPEC_EVOL_IDP_OAUTH_REFRESH_TOKEN.md`
  - [x] `ui/nginx/default.conf`
  - [x] `ui/package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/**`
  - [x] `.github/workflows/**`
- [x] **Exception process**: no exception declared.

## Feedback Loop
- [ ] `attention`: read, then write the `pages-mcp` and agy rows on each tier before the new image.
- [ ] `attention`: merge the branch `docs/pages-mcp-agents` only after the rows and the image.
- [ ] `attention`: roll out the Pages image of this branch with the Auth image, so that both keep the page for two hours.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Rationale: the lots share the same Auth files and one final test cycle.

## UAT Management (in orchestration context)
- [ ] **Mono-branch**: UAT on the integrated branch, listed in Lot N-2.
