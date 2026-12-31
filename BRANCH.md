# Feature: Allowlisted client metadata documents for Pages sign-in

## Objective
- [x] An assistant can sign in to Pages with a client metadata document on the deployer allowlist, without a hand-made client row.
- [x] The allowlist is empty by default; existing OAuth clients and their discovery document are unchanged.
- [x] Resource, scopes and renewal come from local allowlist policy; the fetched document only supplies its own identity, grants, auth method and redirect URIs.

## Scope / Guardrails
- [x] Work in `tmp/pages-split` on `feat/oauth-client-documents` from `origin/main`.
- [x] One migration max in `api/drizzle/*.sql`.
- [x] No new dependency.
- [x] No test, browser, package install or container run on this machine; GitHub runs the tests; `node --check --experimental-strip-types` on changed files.
- [x] Local policy per entry: exact Pages resource for the tier, the two Pages tool scopes, renewal only when the entry enables it.
- [x] Fetched document fields never set the display name, resource, scopes or renewal; the consent screen keeps showing the local row name.
- [x] Handlers keep reading the local `oauth_clients` row through the existing store path.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/auth-hono/src/oauth/wellknown-handler.ts`
  - [x] `packages/auth-hono/src/oauth/state-store-types.ts`
  - [x] `packages/auth-hono/package.json`
  - [x] `packages/auth-hono/CHANGELOG.md`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `packages/auth-hono/tests/oauth-wellknown.test.ts`
  - [x] `packages/auth-hono/tests/oauth-client-documents.test.ts`
  - [x] `api/src/config/env.ts`
  - [x] `api/src/routes/namespaces/oauth-ingress.ts`
  - [x] `api/src/services/auth/oauth-client-documents.ts`
  - [x] `api/src/services/auth/oauth-state-adapter.ts`
  - [x] `api/src/db/schema.ts`
  - [x] `api/drizzle/0052_oauth_clients_client_metadata_document.sql`
  - [x] `api/drizzle/meta/_journal.json`
  - [x] `api/src/scripts/oauth-provision-client-documents.ts`
  - [x] `api/package.json`
  - [x] `api/tests/unit/oauth-client-documents.test.ts`
  - [x] `api/tests/unit/oauth-provision-client-documents.test.ts`
  - [x] `docs/oauth-client-rotation.md`
  - [x] `deploy/k8s/overlays/preprod/idp-identity-sync/client-postcondition.sql`
  - [x] `packages/auth-hono/src/oauth/client-policy.ts`
  - [x] `packages/auth-hono/src/oauth/authorize-handler.ts`
  - [x] `packages/auth-hono/src/index.ts`
  - [x] `api/src/scripts/oauth-register-client.ts`
  - [x] `packages/auth-hono/src/oauth/consent-decision-handler.ts`
  - [x] `packages/auth-hono/src/oauth/token-handler.ts`
  - [x] `packages/auth-hono/src/oauth/initial-refresh-handler.ts`
  - [x] `packages/auth-hono/src/oauth/offline-policy.ts`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/**` (auth-hono version pin in the consumer lock)
  - [x] `api/tests/unit/auth/oauth-state-adapter.client-window.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] Other lockfiles besides the two version mirrors listed under Allowed Paths
  - [x] `deploy/**` except the postcondition file listed above, `ui/**`, `packages/pages/**`, `e2e/**`
- [x] **Conditional Paths**:
  - [x] None (the single migration is listed under Allowed Paths).

## Feedback Loop
- [x] Lot 0: branch created from `origin/main` (`08c2e4dc05` at creation); the previous branch in this worktree was clean.

## AI Flaky tests
- [x] Deterministic fixtures only; no AI provider involved.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one pilot slice (discovery flag, allowlist policy, provisioning entry, storage) landing together; no independent sub-workstreams.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and branch file**
- [x] **Lot 1 — Discovery flag in `packages/auth-hono` (opt-in metadata field, legacy document unchanged by default, package version bump, well-known tests)**
- [x] **Lot 2 — Allowlist policy, document validation and bounded fetch in `api/src/services/auth/oauth-client-documents.ts`, env + ingress wiring, unit tests**
- [x] **Lot 3 — Storage of the checked document digest on `oauth_clients` (one migration, schema, record adapter)**
- [x] **Lot 4 — Provisioning script reusing the registration builder (create, revalidate, reviewed promotion, adoption, withdrawn disable), `api/package.json` script wiring, runbook section**
- [x] **Lot 5 — Integration fixture: public client through discovery, authorize, consent, token exchange and refresh; scope/resource denial; disabled client**
- [x] **Lot 6 — Final checks available on this machine (`node --check`), push, draft PR to `main` without the `merge-train` label**
