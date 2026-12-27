# Feature: Mount Remote with the shared site header and portfolio navigation

## Objective
- [x] Bind the approved desktop and phone navigation to the authenticated catalogue and a single conversation.

## Scope / Guardrails
- [x] Use remote-shell on feat/remote-site-ui, offline Make with ENV=test-remote-bar last, no service ports.
- [x] Keep grants, drafts, reconnect and CSP intact. Leave stop confirmation and revocation to stp-apps.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/site-header/src/**`
  - `packages/remote/src/ui/shell/**`
  - `packages/remote/src/ui/catalogue/**`
  - `packages/remote/src/ui/i18n/**`
  - `packages/remote/src/ui/chat/contract.ts`
  - `packages/remote/build.mjs`
  - `packages/remote/package.json`
  - `packages/remote/package-lock.json`
  - `package-lock.json`
  - `packages/remote/Makefile`
  - `packages/remote/Dockerfile`
  - `packages/remote/Dockerfile.dockerignore`
  - `packages/remote/tests/header-ui.test.ts`
  - `packages/remote/tests/live-shell-ui.test.ts`
  - `packages/remote/tests/catalogue-ui.test.ts`
  - `packages/remote/tests/ds-session-list.test.ts`
  - `packages/remote/tests/ui-language.test.ts`
  - `packages/remote/tests/image-contract.test.ts`
  - `packages/remote/tests/asset-fingerprints.test.ts`
  - `packages/remote/tests/browser-gate/**`
  - `packages/remote/tests/fixtures/ui/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
  - `packages/remote/src/ui/session-controls/**`, `packages/chat-ui/**`, `packages/pages/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`
- **Exception process**:
  - [x] Record BR02-EXn with rationale, impact and rollback before expanding scope.

## Feedback Loop
- [x] BR02-EX1 Align the Remote workspace lock with the standalone lock for the published Pages theme. Revert both lock entries with the manifest to roll back.
- [x] Use verified local candidates only. Defer publication pins and integration of stop confirmation to the conductor.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Multi-branch with CHAT consuming the typed conversation slot.

## UAT Management (in orchestration context)
- [ ] Review the integrated site after both lanes and stp-apps.

## Plan / Todo (lot-based)
- [x] **Lot 1** Verify scope and base Pages 03c2c0cda7. Compare stp-apps and retain stop-order-ui and step-up-recovery-ui.
- [x] **Lot 3** Define the Svelte mount, named conversation snippet and typed registration.
  - [x] Wire the shell before the first catalogue read.
  - [x] Compile Svelte templates as DOM trees and guard against duplicate runtime and embedded pane imports.
  - [x] Include package-level CSS in the fingerprinted pane stylesheet.
  - [x] Compile one client with external CSS and verify image-contract.test.ts.
  - [x] Add persistent busy actions, dismiss and restore methods to shared controls.
  - [x] Retire the old phone-menu binding and stylesheet.
  - [x] Bind SharedHeader to the signed-in account, locale and stop order lifecycle.
  - [x] Mount the shared bar in the account root and remove the unused phone menu.
  - [x] Rebuild SharedHeader and check Pages artifact-frame.test.ts. All 29 pass after removing the obsolete Modal shim in the offline Pages copy.
- [x] **Lot 4** Check account actions, stop retry and focus in header-ui and live-shell-ui.
- [x] Mount the public PortfolioPane component in the same Svelte root as the conversation.
- [x] **Lot 5** Connect authorized rows, partial data, search, rail and drawer.
  - [x] Connect search, inactive filter, section controls, request indicators and available conversation metadata.
  - [x] Add desktop shortcuts, phone section actions, a contained drawer and focus return.
  - [x] Serve five local tool symbols and keep unknown tools unnamed. Fit measured status into 30px rows.
  - [x] Update fixture commands for the single available row and verify marks, names and literal untrusted strings.
  - [x] Isolate Remote language, theme and split preferences from Pages. Keep search folds independent.
  - [x] Adapt browser interactions for the shared bar, scoped session rows and conversation actions.
  - [x] Validate the latest packed pane and bilingual composer with 112 targeted tests.
  - [ ] Run full browser-gate login, language, phone, grid, open and pane with the server in CI.
  - [x] Bind the mount's public exports explicitly for NodeNext as well as the Svelte compiler.
  - [x] Compare 1440, 390 and 360 in both themes. Check keyboard, touch and resize.
