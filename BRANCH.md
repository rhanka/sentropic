# Feature: Pin the Pages reader header

## Objective
- [x] Implement the accepted Pages header behavior in SPEC-FINAL-A1.md.

## Scope / Guardrails
- [x] Worktree pages-replay, branch feat/pages-header-pin, based on sentropic main at 4f30706602.
- [x] Use the owner-provided host test lock and browser lock for targeted verification.
- [x] Retain Remote behavior and keep page defaults and the design system Header outside A1.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/core/src/header-contract.ts`
  - [x] `packages/pages/server/reader-header-script.ts`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/shell/svelte/build.mjs`
  - [x] `packages/pages/shell/svelte/host.ts`
  - [x] `packages/pages/shell/svelte/src/App.svelte`
  - [x] `packages/pages/shell/svelte/src/FoldingHeader.svelte`
  - [x] `packages/pages/shell/svelte/src/Reader.svelte`
  - [x] `packages/pages/shell/svelte/src/main.ts`
  - [x] `packages/pages/shell/svelte/src/locale.ts`
  - [x] `packages/pages/shell/svelte/src/reader-header.ts`
  - [x] `packages/pages/shell/svelte/src/reader-header-frame.ts`
  - [x] `packages/pages/shell/svelte/src/reader-location.ts`
  - [x] `packages/pages/shell/svelte/src/reader-navigation.ts`
  - [x] `packages/pages/shell/svelte/src/style.css`
  - [x] `packages/pages/tests/reader-header.test.ts`
  - [x] `packages/pages/tests/static-page.test.ts`
  - [x] `packages/pages/tests/artifact-frame.test.ts`
  - [x] `packages/pages/tests/head-prefix.test.ts`
  - [x] `packages/pages/tests/reader-agent.test.ts`
  - [x] `packages/pages/tests/fixtures/counting-store.ts`
  - [x] `packages/pages/tests/fixtures/v0/server-http.ts`
  - [x] `packages/site-header/src/BarControl.svelte`
  - [x] `packages/site-header/src/SharedHeader.svelte`
  - [x] `packages/site-header/src/SharedHeader.svelte.d.ts`
  - [x] `packages/remote/tests/header-ui.test.ts`
  - [x] `scripts/instance/pages-limits.test.mjs`
  - [x] `scripts/instance/check-image.mjs`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] Local browser qualification uses Chromium. Windows Firefox and macOS Firefox and Safari require those platforms.
- [x] PR 1418 review follow-up: protect peeks from repeated leave requests, handle taps on skip-link targets, and keep reveal available during gate and consent requests.
- [x] PR 1418 CI follow-up: fit the full owner toolbar at phone widths and use the same compiled frame script in the instance worker and HTTP fixtures.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Single feature branch with atomic commits.

## UAT Management (in orchestration context)
- [x] Verify the regular, detached and temporary header at desktop, tablet and phone widths.
- [x] Inspect light and dark desktop and phone captures.
- [x] Verify the full signed-in owner toolbar at 390, 360 and 320 px in French and English, with and without comments.

## Plan / Todo (lot-based)
- [x] Serve an account and artifact preference key and insert the page shortcut and touch script.
- [x] Bind page requests and host state messages to the published frame.
- [x] Add optional pressed state and tooltip to shared bar controls and keep the shell readable without storage.
- [x] Add the Pages pin, focus handling, temporary display and feedback.
- [x] Extend reader-header, head-prefix, artifact-frame and Remote header-ui coverage.
- [x] Let standalone pages keep their native Alt+H behavior.
- [x] Verify that the phone comment panel stays open when a temporary header closes.
- [x] Mirror the production script inventory in the browser fixture for CSP and legacy encodings.
