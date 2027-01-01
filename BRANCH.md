# Feature: Pages can be installed like an app (PWA manifest, icons, safe areas)

## Objective
- [ ] On iPhone (Share, Add to Home Screen), Android and desktop Chrome, Pages installs with its own name and icon and opens full screen on the list of pages; back gesture and sign-in keep working. No service worker, no offline copy.

## Scope / Guardrails
- [ ] Scope limited to `packages/pages` shell assets, head, CSS and one new test file; work in worktree `tmp/comment-follow` on `feat/pages-install`; leave untracked `packages/pages/.shots/` alone.
- [ ] No docker, npx, dependency installation, build or test on this machine: GitHub CI runs them; `node --check --experimental-strip-types` only for TypeScript syntax.
- [ ] Make-only commits via `make commit MSG="..."` in a separate call after `git add` of named files; commits under 150 lines; no AI attribution trailer; no force push; never merge.
- [ ] `@sentropic/pages` is private (`0.0.0`), so no package version bump applies.

## Branch Scope Boundaries (MANDATORY)
- [ ] **Allowed Paths (implementation scope)**:
  - [ ] `BRANCH.md`
  - [ ] `packages/pages/shell/svelte/host.ts`
  - [ ] `packages/pages/shell/svelte/build.mjs`
  - [ ] `packages/pages/shell/svelte/assets/manifest.webmanifest`
  - [ ] `packages/pages/shell/svelte/assets/icon-192.png`
  - [ ] `packages/pages/shell/svelte/assets/icon-512.png`
  - [ ] `packages/pages/shell/svelte/assets/icon-512-maskable.png`
  - [ ] `packages/pages/shell/svelte/assets/apple-touch-icon.png`
  - [ ] `packages/pages/shell/svelte/src/style.css`
  - [ ] `packages/pages/shell/svelte/src/selection/review.css`
  - [ ] `packages/pages/tests/installability.test.ts`
- [ ] **Forbidden Paths (must not change in this branch)**:
  - [ ] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`
  - [ ] `packages/pages/deploy/**` (ingress paths are only reported, in the PR body / OUT.md)
  - [ ] `packages/pages/server/**`, `packages/site-header/**`, `packages/pages/package.json`
- [ ] **Conditional Paths**: None.

## Feedback Loop
- [ ] Ingress note for the deploy team: the new paths (`/manifest.webmanifest`, `/icon-192.png`, `/icon-512.png`, `/icon-512-maskable.png`, `/apple-touch-icon.png`) fall under the existing site catch-all to `pages-shell` in `packages/pages/deploy/v1/k8s/base/ingress.yaml`, so no ingress change is expected; confirm no edge cache rule strips them. Reported, not changed here.
- [ ] CSP note: `manifest-src 'self'` appended to the shell CSP in `host.ts` (the manifest fetch otherwise falls back to `default-src 'none'` and Chrome refuses it); manifest colours are the Entropic light surface (`#ffffff`, `--st-semantic-surface-default`), dark `theme-color` `#080c10` is the dark surface token converted from `oklch(15% 0.012 250)`.

## AI Flaky tests
- [ ] None: deterministic shell-render tests only, no AI provider involved.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick** — single branch, GitHub CI as the only test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Manifest, icons and head tags**
  - [x] `manifest.webmanifest` in shell assets: name Sentropic Pages, short_name Pages, id/start_url/scope `/`, standalone, Entropic light surface colours, icons 192 + 512 + 512 maskable.
  - [x] PNG icons rasterised from `SENT-logo-squared.svg` on opaque white, each under 20 KB; build copies them (and the manifest) into `dist`.
  - [x] `host.ts`: serve `/manifest.webmanifest` and the icons via `shellFiles` with the same headers as other shell assets; CSP gains `manifest-src 'self'` appended (without it the manifest fetch falls back to `default-src 'none'`); list head gains manifest link, apple-touch-icon 180, apple title, light/dark theme-color and `viewport-fit=cover`; a published page (`/p/<id>` or its own host) keeps the plain head so `Reader.svelte` keeps its own favicon.
- [x] **Lot 2 — Safe areas**
  - [x] Header `.st-appHeader` padded by `env(safe-area-inset-*)`; bottom flow bar and reader feedback lifted by `env(safe-area-inset-bottom)`.
- [x] **Lot 3 — Tests**
  - [x] New `packages/pages/tests/installability.test.ts`: manifest valid and served with its type to a signed-out visitor (shell render needs no actor), icons exist with real size and under 20 KB, head tags on the list and absent on a page, `/raw` unchanged (no shell file serves there).
  - [x] Syntax check with `node --check --experimental-strip-types`; `make scope-check` before each commit.
- [x] **Lot 4 — PR**
  - [x] One DRAFT pull request (at most 4 pushes), read its CI run and correct real failures; never merge.
