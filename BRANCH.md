# feat(remote): align Remote sign-in with the design-system login screen

## Objective
- [x] Use `<st-login-screen>` from Elements 0.24.1 and keep Remote's OIDC redirects, passkey requirements and CSP intact.

## Scope / Guardrails
- [x] Work in `tmp/clones/remote-login` on `feat/remote-login-ds` with API 9711, UI 6011, Maildev 1711 and `ENV=test-remote-login` last.
- [x] Keep #1280 read-only. Preserve the owner's merge gate and the shared main checklist.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`

## Feedback Loop
- [x] The frozen registry does not index the standalone lock. Match the production image for locked tarball URLs, retaining npm integrity checks and frozen candidate resolution.
- [x] #1268 removed the local sign-in card. Signed-out HTML requests redirect to `/auth/login`, then to the issuer. The issuer owns the provider configuration.
- [x] The browser gate serves the vanilla screen on its issuer origin using the built Remote assets. The live IdP supplies its own screen through #1280. No extra sign-in step or provider endpoint is added to Remote.

## AI Flaky tests
- [x] No exceptions or timeout changes.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the private Remote package.

## UAT Management
- [x] Check the passkey action, provider visibility and same-origin styles at desktop and mobile widths.

## Plan / Todo (lot-based)
- [x] Lot 0 — Verify the lane, current redirects and DS login export.
- [x] Lot 1 — Pin Elements 0.24.1 in the package and workspace locks.
- [x] Lot 2 — Render the shared screen and serve its CSS fallback from the same origin.
- [x] Lot 3 — Verify the Chromium flow and CSP, including the stylesheet fallback.
- [x] Lot 4 — Run build, typecheck, lint, live-shell-ui.test.ts, main-startup.test.ts, mesh-dedicated-origin.test.ts, site-login-live.test.ts and relocation-equivalence.test.ts.
- [ ] Lot 5 — Track PR checks and address review findings. The conductor merges after owner approval.

## Screenshots
- [x] Chromium on the browser gate issuer with no configured providers. Entropic uses the same light palette under both color preferences, as in #1280.
- [x] `tmp/remote-login-shots/remote-light-1440.png`
- [x] `tmp/remote-login-shots/remote-dark-1440.png`
- [x] `tmp/remote-login-shots/remote-light-390.png`
- [x] `tmp/remote-login-shots/remote-dark-390.png`
