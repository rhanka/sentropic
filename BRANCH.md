# Feature: Connect assistants through OAuth registration

## Objective
- [x] Let people connect dynamically registered assistants to an enabled product after explicit approval.

## Scope / Guardrails
- [x] Increment 1 covers registration, consent, configuration, limits and package versions.
- [x] Use `tmp/remote-attach` on `feat/open-assistants`.
- [x] Use GitHub CI for builds and tests. Use host syntax checks and the host harness for the branch.
- [x] Use English for branch materials.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/auth-hono/**`
  - `packages/auth-ui/**`
  - `api/src/config/env.ts`
  - `api/src/routes/auth/oauth.ts`
  - `api/src/routes/namespaces/oauth*.ts`
  - `api/src/services/auth/**`
  - `packages/remote/package.json`
  - `api/tests/api/auth/oauth-assistants.test.ts`
  - `api/tests/unit/auth/oauth-assistants.test.ts`
  - `api/tests/unit/gateway-package-version.test.ts`
  - `api/package-lock.json`
  - `apps/auth-idp/**`
  - `package-lock.json`
  - `ui/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/**`
  - `packages/cluster-mesh/**`
  - `packages/llm-gateway/package.json`
  - `packages/llm-gateway/CHANGELOG.md`
  - `scripts/ci/**`
  - `spec/WORKFLOW_AUTH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
  - `Makefile` (the llm-gateway version of the published-install check)
- **Exception process**:
  - [x] Record any exception ID, rationale, impact and rollback in Feedback Loop before touching the path.

## Feedback Loop
- [x] `attention`: `OA-EX1` changes one version, llm-gateway 0.26.7, in `Makefile` and `.github/workflows/ci.yml`. Impact: the published-install check uses the released peer. Rollback: put 0.26.6 back.
- [x] The kept shares and account readings (PR 1481, PR 1482) are joined here for one test cycle.
- [x] Use a schema-valid refresh fixture and exercise IdP approval through the consent redirect.
- [x] Validate agreement dates before rendering the connection list.
- [x] Match both selected auth archive integrities to the GitHub package candidates.
- [x] Exercise renewal coverage, malformed agreement entries and owner isolation in the IdP integration suite.
- [x] Cover legacy agreement withdrawal and mixed product approvals on the database adapter.
- [x] Review follow-up covers stored grants, legacy connection withdrawal, callback handling and operating guidance.
- [x] Applied the review decisions for mode, registration limits, callback IDs and one product per stored client.

## AI Flaky tests
- [x] Keep existing timeouts and require evidence for any flaky classification.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single integrated worktree and CI cycle).

## UAT Management (in orchestration context)
- [x] Use the same image revision for the IdP and its preproduction qualification.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm the worktree, branch, order and design.
  - [x] Check the npm registry before choosing package versions.
- [x] **Lot 1 — Registration and consent**
  - [x] Add bounded registration and validate identifiers, product selection and callbacks.
  - [x] Require a signed-in person to approve each assistant authorization.
  - [x] Wire IdP discovery, settings and transaction-bound persistence.
  - [x] Set PKCE and ACR explicitly in the stored assistant client template.
  - [x] Render the assistant agreement and local refusal in English and French.
  - [x] Cover registration and authorization in `packages/auth-hono/tests/oauth-assistants*.test.ts`.
  - [x] Cover consent presentation in `packages/auth-ui/tests/oauth-consent-rendering.test.ts`.
  - [x] Cover host settings in `api/tests/unit/auth/oauth-assistants.test.ts` and the round trip in `api/tests/api/auth/oauth-assistants.test.ts`.
  - `api/tests/unit/gateway-package-version.test.ts`
  - [ ] Preproduction owner UAT: open Pages, register an assistant, accept and list pages.
- [ ] **Lot 2 — Release and GitHub validation**
  - [ ] Update versions, changelogs and lock and packaging pins.
  - [x] Check changed JavaScript and TypeScript syntax and run the harness scope gate.
  - [x] Lock Remote to published Auth Hono 0.19.10 for clean workspace installs.
  - [x] Keep callback validation available to the IdP SQL checks.
  - [x] Keep the authorize handler independent of the registration router at load time.
  - [ ] Open a draft pull request and inspect auth-hono, auth-ui, API and sign-in site CI.
- [x] **Lot 3 — My connections**
  - [x] List and withdraw product agreements under the IdP session.
  - [x] Cover person and product isolation, typed clients and renewals in `api/tests/api/auth/oauth-assistants.test.ts`.
  - [x] Cover the list, confirmation and empty state at 390 px in `apps/auth-idp/smoke/auth-words-screens.ts`.
  - [x] Pin the packed archives and the Cluster Mesh candidate of Remote.
  - [ ] Qualify the joined branch in CI.
