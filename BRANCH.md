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
  - [x] `api/src/routes/namespaces/auth/cm-email.ts`
  - [x] `api/src/routes/namespaces/auth/cm-http.ts`
  - [x] `api/src/routes/namespaces/auth/cm-magic-link.ts`
  - [x] `api/src/routes/namespaces/auth/cm-registration.ts`
  - [x] `api/src/routes/namespaces/session-device.ts`
  - [x] `api/src/scripts/oauth-register-client.ts`
  - [x] `api/src/services/auth/consent-store-adapter.ts`
  - [x] `api/src/services/auth/oauth-client-seed.ts`
  - [x] `api/src/services/device-code-store.ts`
  - [x] `api/src/services/identity/cm-mail-quota.ts`
  - [x] `api/src/utils/client-ip.ts`
  - [x] `api/src/utils/numeric-code.ts`
  - [x] `api/tests/api/auth/cm-code-answers.test.ts`
  - [x] `api/tests/api/auth/cm-mail-quota.test.ts`
  - [x] `api/tests/api/auth/idp-magic-link-continuation.test.ts`
  - [x] `deploy/k8s/base/37-oauth-register-service-client-job.yaml`
  - [x] `api/tests/api/auth/cm-registration-flow.test.ts`
  - [x] `api/tests/api/auth/oauth-client-switch-off.test.ts`
  - [x] `api/tests/api/auth/oauth-pending-admin-approval-token.test.ts`
  - [x] `api/tests/api/auth/oauth-refresh.integration.test.ts`
  - [x] `api/tests/api/auth/oauth-shared-client-renewal.test.ts`
  - [x] `api/tests/api/auth/oauth-wellknown.test.ts`
  - [x] `api/tests/api/auth/registration.test.ts`
  - [x] `api/tests/api/auth/remote-revocation.test.ts`
  - [x] `api/tests/api/cluster-mesh-memory.test.ts`
  - [x] `api/tests/limit/rate-limiting.test.ts`
  - [x] `api/tests/unit/auth-rate-limit-disabled.test.ts`
  - [x] `api/tests/unit/auth-rate-limiters.test.ts`
  - [x] `api/tests/unit/auth/cm-preprod-idp-runtime.test.ts`
  - [x] `api/tests/unit/client-ip.test.ts`
  - [x] `api/tests/unit/device-code-store.test.ts`
  - [x] `api/tests/unit/device-route.test.ts`
  - [x] `api/tests/unit/numeric-code.test.ts`
  - [x] `api/tests/unit/oauth-register-client.test.ts`
  - [x] `api/tests/unit/oauth-state-secret.test.ts`
  - [x] `apps/auth-idp/web/package-lock.json`
  - [x] `deploy/k8s/base/36-oauth-register-client-job.yaml`
  - [x] `docs/oauth-client-rotation.md`
  - [x] `package-lock.json`
  - [x] `packages/auth-hono/CHANGELOG.md`
  - [x] `packages/auth-hono/package.json`
  - [x] `packages/auth-hono/src/oauth/audit.ts`
  - [x] `packages/auth-hono/src/oauth/authorize-handler.ts`
  - [x] `packages/auth-hono/src/oauth/redirect-utils.ts`
  - [x] `packages/auth-hono/src/oauth/wellknown-handler.ts`
  - [x] `packages/auth-hono/tests/oauth-audit.test.ts`
  - [x] `packages/auth-hono/tests/oauth-authorize.test.ts`
  - [x] `packages/auth-hono/tests/oauth-resource-indicator.test.ts`
  - [x] `packages/auth-hono/tests/oauth/authorize-offline-access.test.ts`
  - [x] `packages/auth-hono/tests/oauth/callback-id-redirect.test.ts`
  - [x] `packages/auth-ui/README.md`
  - [x] `packages/auth-ui/package.json`
  - [x] `packages/auth-ui/src/components/AuthDevicePair.svelte`
  - [x] `packages/auth-ui/src/components/AuthDevices.svelte`
  - [x] `packages/auth-ui/src/components/AuthFederationVerifyEmail.svelte`
  - [x] `packages/auth-ui/src/components/AuthLinkedIdentities.svelte`
  - [x] `packages/auth-ui/src/components/AuthLogin.svelte`
  - [x] `packages/auth-ui/src/components/AuthMagicLinkVerify.svelte`
  - [x] `packages/auth-ui/src/components/AuthRegister.svelte`
  - [x] `packages/auth-ui/src/components/OAuthConsent.svelte`
  - [x] `packages/auth-ui/src/errors.ts`
  - [x] `packages/auth-ui/src/labels.ts`
  - [x] `packages/auth-ui/src/oauth-consent.ts`
  - [x] `packages/auth-ui/src/transport-fetch.ts`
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
  - [x] Two hours to sign in; ten minutes for the consent step and a forced new sign-in.
  - [x] Resource checked on return from the sign-in, as the scopes are.
  - [x] Tests: `oauth-authorize.test.ts`, `oauth-resource-indicator.test.ts`, `oauth-state-secret.test.ts`.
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
  - [ ] `make test-api-unit SCOPE="tests/unit/auth-rate-limiters.test.ts tests/unit/oauth-state-secret.test.ts" ENV=test-ci-api`
  - [ ] `make test-api-endpoints SCOPE="tests/api/auth/cm-mail-quota.test.ts tests/api/auth/oauth-client-switch-off.test.ts tests/api/auth/idp-magic-link-continuation.test.ts" ENV=test-ci-api`
  - [ ] `make test-auth-hono ENV=test-ci-api` and `make test-auth-ui ENV=test-ci-api`
  - [x] Bumped `packages/auth-hono` to 0.19.9 and `packages/auth-ui` to 0.9.7.
  - [ ] Final gate step 1: create or update the PR with this file as its body.
  - [ ] Final gate step 2: branch CI green on that PR.
  - [ ] Final gate step 3: after UAT and CI, commit the removal of `BRANCH.md`, push and merge.
