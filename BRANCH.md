# fix(remote): send signed-out users to the IdP login and apply the design system

## Objective
- [x] Use the common IdP login and the same default Entropic theme as AuthLogin.

## Scope / Guardrails
- [x] Isolate fix/remote-login-ds in tmp/clones/remote-login with test-remote-login and ports 9597 / 5897 / 1597.
- [x] Use Make with ENV last. Preserve strict CSP, terminal behavior and the existing OIDC flow. No cluster or merge.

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
- [x] Bundle the Inter license alongside the font. Exercise the font, popup templates and JSON refusal in the candidate image.
- [x] Verified explicit HTML exclusion with a wildcard and session checks on an additional HTML file under the asset mount.
- [x] Integrated main at fb43c2e70 without rewriting branch history. Preserve the shared main checklist at handoff.
- [x] npm lists @sentropic/design-system-elements 0.23.0 without a login export. Remote has no separate sign-in screen after the redirect.
- [x] BR01-EX1 — Record only Remote build assets in the workspace lock for the workspace install gate. Revert with the package manifest and standalone lock.

## AI Flaky tests
- [x] No exceptions or increased timeouts.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for Remote.

## UAT Management
- [ ] Check direct IdP navigation, authenticated shell and passkey confirmation in browser-gate/gate-driver.mjs.

## Plan / Todo (lot-based)
- [x] Lot 0 — Check branch, inspect auth and CSP, identify the IdP theme. Private package exempt from enforce-package-bump.
- [x] Lot 1 — Require owner session for shell HTML in main-startup.test.ts, mesh-dedicated-origin.test.ts and candidate/image-smoke.ts.
- [x] Lot 2 — Verify API and WebSocket 401 responses without redirects in mesh-dedicated-origin.test.ts and candidate/image-smoke.ts.
- [x] Lot 3 — Remove local login and cover logout and expired sessions in live-shell-ui.test.ts.
- [x] Lot 4 — Bundle the default DS and Inter, validate the shell in live-shell-ui.test.ts.
- [x] Lot 5 — Localize step-up screens and check CSP and assets in step-up-ui.test.ts and main-startup.test.ts.
- [ ] Lot 6 — Verify relocation-equivalence.test.ts, typecheck, lint, build, package tests and candidate gates.
- [ ] Check PR reviews and required CI. Leave the merge to the conductor.
