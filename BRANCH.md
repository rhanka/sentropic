# feat(auth): align the IdP and /auth/login on the design-system login screen

## Objective
- [x] Render the design-system `<st-login-screen>` (Elements 0.24.1 `./login`) on the IdP and the sentropic `/auth/login` passkey screen, keeping every auth behaviour.

## Scope / Guardrails
- [x] Svelte 0.74.0 does not export `LoginScreen`, so the hosts use Elements 0.24.1 `<st-login-screen>`.
- [x] Both CSPs already allow `style-src 'unsafe-inline'` (IdP `apps/auth-idp/idp-app.ts`, static UI without CSP). No CSP change.
- [x] Keep the entropic theme, FR/EN labels, WebAuthn, `login_hint`, federation, lost-device and magic-link flows.
- [x] Make-only, ports 9951/6151/1951, `ENV=test-login-ds`.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/auth-ui/src/**`
  - `packages/auth-ui/package.json`
  - `packages/auth-ui/tests/**`
  - `packages/auth-ui/README.md`
  - `packages/cluster-mesh/ui/LoginScreen.svelte`
  - `packages/cluster-mesh/ui/auth-flow.ts`
  - `packages/cluster-mesh/tests/ui/auth-flow.spec.ts`
  - `api/src/services/auth/federation/registry.ts`
  - `api/src/routes/namespaces/auth/federation.ts`
  - `api/src/routes/namespaces/auth.ts`
  - `api/tests/unit/auth/federation-providers-list.test.ts`
  - `ui/src/lib/services/cm-identity-screens.ts`
  - `ui/src/routes/+layout.svelte`
  - `ui/src/routes/auth/federation/**`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `apps/auth-idp/web/**`
  - `apps/auth-idp/screen-smoke.ts`
  - `ui/package.json`
  - `package-lock.json`
  - `e2e/tests/02-auth-login-ds.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] BRLDS-EX1 — `docker-compose.ci.yml` (auth-idp) and `docker-compose.test.yml` (api) set an inert GitHub federation client. Rationale: the IdP screen smoke and the login e2e must cover a configured non-Google provider (review round 2). Impact: test stacks only, GitHub is never contacted. Rollback: delete the two env lines in each file.

## Feedback Loop
- [x] attention: Pages, Immo and Remote stay out of scope. Remote waits for Elements 0.24.1.

## AI Flaky tests
- [x] None expected. No AI path is touched.

## Orchestration Mode (AI-selected)
- [x] Mono-branch. One builder, one test cycle.

## UAT Management (in orchestration context)
- [x] Screenshots under `tmp/login-ds-shots/` for light/dark at 1440 and 390 px. Owner UAT after CI.

## Plan / Todo (lot-based)
- [x] Lot 1 — auth-ui 0.9.4 renders `<st-login-screen>` in `AuthLogin` with an optional Elements peer.
- [x] Lot 1 gate — `make test-auth-ui` 64/64 and the selected fixture aligned on auth-ui 0.9.4.
- [x] Lot 2 — IdP web and the sentropic UI install Elements 0.24.0 and pass the sign-up link.
- [x] Lot 2 gate — `make build-idp-web` and `make typecheck-idp-web` pass.
- [x] Lot 3 — E2E check that the DS screen renders and the passkey button calls the login options handler.
- [x] Lot 4 — Screenshots, PR, CI green.
- [x] Lot 5 — Federation buttons follow the server configuration (`GET /api/v1/auth/federation/providers`) on the IdP and the sentropic `/auth/login`; Google is optional and no button shows when nothing is configured.
- [x] Lot 6 — Review round 2: per-host federation callback with blank overrides ignored, lost-device and sign-up links active during a pending passkey request.
- [x] Lot 6 — `/auth/federation/verify-email` on the IdP and sentropic hosts (auth-ui `AuthFederationVerifyEmail`), IdP register follows the configured providers.
- [x] Lot 6 — Elements 0.24.1 on both hosts (constructable stylesheet), smoke and e2e require the provider list and cover an inert GitHub provider.
