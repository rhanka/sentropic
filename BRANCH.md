# Feature: Use the shared site bar in Pages

## Objective
- [x] Keep Comments in the bar at every width and move phone sharing into the menu.

## Scope / Guardrails
- [x] Work only in sites-bar-real on feat/pages-site-bar. Use Make with ENV=test-pages-site-bar last, offline fixtures and no service ports.
- [x] Keep the existing review surfaces, permissions and version binding. Leave the rendered Remote bar unchanged.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/site-header/src/*.svelte`
  - `packages/site-header/src/SharedHeader.svelte.d.ts`
  - `packages/site-header/src/*.css`
  - `packages/site-header/src/fonts/**`
  - `packages/pages/package.json`
  - `packages/pages/package-lock.json`
  - `packages/pages/shell/svelte/src/**`
  - `packages/pages/shell/svelte/build.mjs`
  - `packages/pages/shell/svelte/host.ts`
  - `packages/pages/tests/artifact-frame.test.ts`
  - `packages/pages/tests/comments-ui.test.ts`
  - `packages/pages/tests/fixtures/static-page/hosts.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`, `packages/remote/**`
  - `packages/site-header/src/phone-menu.ts`, `packages/site-header/src/phone-menu.css`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`
- **Exception process**:
  - [x] Record BR01-EXn with rationale, impact and rollback before expanding scope.

## Feedback Loop
- [x] Use published Svelte components only. Both packages are private. No publication.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the shared binding and its first consumer.

## UAT Management (in orchestration context)
- [ ] Owner review on the draft head before merge.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline** Check branch, freeze the approved mockup and inspect existing reader tests.
- [x] **Lot 1 — Shared controls**
  - [x] Pin published design-system-svelte 0.75.1 and matching themes.
  - [x] Share framed controls and menu selection with focus restoration.
  - [x] Add the mobile drawer for secondary services and account options.
  - [x] Use AppHeader for the single-row layout and long document title.
  - [x] Share mode, locale and account choices across breakpoints.
  - [x] Compose the service menus, account, language and appearance in site-header.
  - [x] Serve the licensed face under the shell policy.
- [x] **Lot 2 — Pages**
  - [x] Move the title and page actions into the shared bar and preserve dialog focus.
  - [x] Use the visible identity as the mobile dialog description.
  - [x] Start block capture through Comments and retain all thread actions.
- [ ] **Lot 3 — Validation and UAT**
  - [x] Match the reference controls and keep the account at the bottom of the phone menu.
  - [ ] Exercise artifact-frame.test.ts, comments-ui.test.ts and static-page.test.ts with the updated mobile sign-in fixture.
  - [ ] Compare 1440, 390 and 360 in both modes against the reference. Check keyboard, FR/EN, sharing and comment access.
  - [ ] Verify typecheck, build and CI. No API, extension or database change.
  - [ ] Confirm reader behavior on a real signed-in phone before approval.
