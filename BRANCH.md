# Feature: Installable Remote and corrected French texts

## Objective
- [x] Remote installs like Pages (manifest, icons, head tags) with no service worker.
- [x] Apply the French text corrections to Remote messages and quoting tests.

## Scope / Guardrails
- [x] Work only in `tmp/pages-split` on branch `feat/remote-install`.
- [x] No docker, npx, dependency installation, build or test run on this machine; GitHub runs them.
- [x] No deployment file change; unrouted new paths are listed in the report.
- [x] No PR and no GitHub run in this branch; push once at the end.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/remote/src/ui/shell/manifest.webmanifest`
  - [x] `packages/remote/src/ui/shell/icon-192.png`
  - [x] `packages/remote/src/ui/shell/icon-512.png`
  - [x] `packages/remote/src/ui/shell/icon-512-maskable.png`
  - [x] `packages/remote/src/ui/shell/apple-touch-icon.png`
  - [x] `packages/remote/src/ui/shell/index.html`
  - [x] `packages/remote/src/ui/shell/app.ts`
  - [x] `packages/remote/src/ui/i18n/messages.ts`
  - [x] `packages/remote/build.mjs`
  - [x] `packages/remote/src/main.ts`
  - [x] `packages/remote/tests/installability.test.ts`
  - [x] `packages/remote/tests/step-up-recovery-ui.test.ts`
  - [x] `packages/remote/tests/ui-language.test.ts`
  - [x] `packages/remote/tests/fleet-ui.test.ts`
  - [x] `packages/remote/tests/live-shell-ui.test.ts`
  - [x] `packages/remote/tests/chat-answers-ui.test.ts`
  - [x] `packages/remote/tests/chat-ui.test.ts`
  - [x] `packages/remote/tests/browser-gate/pane.browser.ts`
  - [x] `packages/remote/tests/fixtures/ui/browser.ts`
  - [x] `packages/remote/tests/asset-fingerprints.test.ts`
  - [x] `packages/remote/equivalence.json`
  - [x] `packages/remote/tests/browser-gate/login.browser.ts`
  - [x] `packages/remote/tests/candidate/image-smoke.ts`
  - [x] `packages/pages/tests/public-rules-load.test.ts` and `packages/pages/tests/fixtures/any-page/gestures.ts` (joined from pull request 1479 to save a CI round)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/remote/deploy/**`
  - [x] `apps/joint/**`
- [x] **Conditional Paths**:
  - [x] None; any need stops for an explicit exception first.
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] No exception required; deployment routing gaps are reported, not edited.

## AI Flaky tests
- [x] No AI test touched.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single branch on top of pull request 1457, one test cycle on GitHub).

## UAT Management (in orchestration context)
- [x] UAT after GitHub CI, on the integrated branch only.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Installable Remote**
  - [x] Add `manifest.webmanifest` (Sentropic Remote / Remote, `/`, standalone, Pages colours, 192/512/maskable icons).
  - [x] Copy Pages icons byte for byte beside the manifest (same logo; name tells the apps apart).
  - [x] Add manifest, apple-touch-icon, theme-color light/dark and Apple title to `index.html`; keep the present viewport line; no `viewport-fit=cover`.
  - [x] Serve `.webmanifest` as `application/manifest+json` through the existing static mount; add only `manifest-src 'self'` to the CSP.
  - [x] Copy manifest and icons to `dist/ui/assets` in `build.mjs`, a folder the ingress already routes.
  - [x] Add `packages/remote/tests/installability.test.ts` (served signed-out with its type, icon sizes, head tags, CSP).
  - [x] Lot gate: `node --check --experimental-strip-types` on touched TypeScript; GitHub CI runs the rest.
- [x] **Lot 2 — French texts**
  - [x] Apply every correction in `.tmp/remote-install/FRENCH-TEXTS.md` to French texts only; no key or English text changes.
  - [x] Typographic apostrophes and no-break spaces before `:` and `?` across French texts.
  - [x] Update tests quoting the changed texts.
  - [x] Lot gate: `node --check --experimental-strip-types` on touched TypeScript; GitHub CI runs the rest.
- [x] **Final validation**
  - [x] `make scope-check` before every commit.
  - [x] Two commits, each under 150 lines, named files only, no AI attribution.
  - [x] Push `feat/remote-install` once; no pull request, no GitHub run.
  - [x] Report in `.tmp/remote-install/OUT.md` (at most 25 lines, last line `DONE`).
