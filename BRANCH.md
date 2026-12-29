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
  - [ ] Every file changed since `origin/main`, listed in the next commit.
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

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Rationale: the lots share the same Auth files and one final test cycle.

## UAT Management (in orchestration context)
- [ ] **Mono-branch**: UAT on the integrated branch, listed in Lot N-2.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Switch-off of one public client**
  - [x] Test: `api/tests/api/auth/oauth-client-switch-off.test.ts`.
  - [x] Runbook: off and restore for both rows, `pages-mcp` and agy.
  - [x] Registration Job sized for 256Mi of memory.
- [x] **Lot 2 — Shared limits and invited sign-in**
  - [x] General, sign-in, mail and code-answer caps shared by every caller.
  - [x] List of providers counted in the general cap only.
  - [x] Mail count per mailbox and day, only for admitted requests.
  - [x] Limits on code answers, registration and device approvals.
  - [x] Late sign-in brought back to its page.
- [x] **Lot 3 — Consent texts**
  - [x] Each access shown once, in French and English; technical details folded.
  - [x] Waits and refusals shown in the language of the page.
- [x] **Lot 4 — Any command-line agent can sign in**
  - [x] One callback id accepted at the end of a registered loopback address.
  - [x] Renewal announced; `offline_access` ignored without the right.
  - [x] Renewals of the other agents kept after a covered approval.
- [ ] **Lot N-2** UAT
  - [ ] An invited person signs in and opens the shared page.
  - [ ] Each command-line agent signs in, then renews after one hour.
- [x] **Lot N-1 — Docs consolidation**
  - [x] Specification aligned with the consent screen and the renewal rules.
- [ ] **Lot N — Final validation**
  - [ ] `make typecheck-api ENV=test-ci-api` and `make lint-api ENV=test-ci-api`
  - [ ] `make test-api-unit SCOPE=tests/unit/auth-rate-limiters.test.ts ENV=test-ci-api`
  - [ ] `make test-api-endpoints SCOPE="tests/api/auth/cm-mail-quota.test.ts tests/api/auth/oauth-client-switch-off.test.ts" ENV=test-ci-api`
  - [ ] `make test-auth-hono ENV=test-ci-api` and `make test-auth-ui ENV=test-ci-api`
  - [x] Bumped `packages/auth-hono` to 0.19.9 and `packages/auth-ui` to 0.9.7.
  - [ ] Final gate step 1: create or update the PR with this file as its body.
  - [ ] Final gate step 2: branch CI green on that PR.
  - [ ] Final gate step 3: after UAT and CI, commit the removal of `BRANCH.md`, push and merge.
