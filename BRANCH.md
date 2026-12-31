# fix(pages): phone comment selection follows scroll, own avatar shows own initials

## Objective
- [x] A fresh selection outline follows its target on page scroll, inner-container scroll, pinch and viewport change, or leaves the view with it.
- [x] The avatar of my own message shows the initials of my name; the written author stays « Moi » / « You »; never the e-mail.

## Scope / Guardrails
- [x] Use `tmp/pages-split` on `fix/pages-phone-comments` based on `origin/fix/pages-agent-author` (PR 1469, unmerged at branch creation).
- [x] Change `core/src/review/anchor.ts` as little as possible, ideally not at all (the design system ports it).
- [x] No test, browser or container on this machine: GitHub runs them; `node --check --experimental-strip-types` allowed locally.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/shell/svelte/src/selection/ReviewCapture.svelte`
  - [x] `packages/pages/shell/svelte/src/selection/geometry.ts`
  - [x] `packages/pages/shell/svelte/src/selection/Overlay.svelte`
  - [x] `packages/pages/shell/svelte/src/Reader.svelte`
  - [x] `packages/pages/shell/svelte/src/reader-comments.ts`
  - [x] `packages/pages/tests/artifact-frame.test.ts`
  - [x] `packages/pages/tests/reader-own-label.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, locks, `packages/pages/.shots/`, `packages/pages/core/src/review/anchor.ts` (unless a minimal recorded exception proves unavoidable)
- [x] **Conditional Paths**:
  - [x] None.

## Feedback Loop
- [x] Defect 1 cause found before fixing: fresh-pick `near` boxes are a one-time snapshot and the pick anchor is never tracked by the frame `view` refresh stream, unlike saved pins.
- [x] Defect 2 cause: own `displayLabel` falls back to « Moi » / « You » when `/labels` omits the own principal, and the avatar derives initials from that pronoun.
- [x] Own name source: the session account (`/auth/me` displayName, already feeding the site header), guarded against e-mail-shaped values.

## AI Flaky tests
- [x] Use deterministic fixtures with invented content, no AI provider.

## Orchestration Mode (AI-selected)
- [x] Single branch based on `fix/pages-agent-author`.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Selection outline follows scroll (track the fresh pick, refresh its near boxes, browser test at 390px with a diagram card)**
- [x] **Lot 2 — Own-name label for the avatar (Reader account to reader-comments fallback, unit test)**
- [x] **Lot 3 — Push; PR to `main` only after PR 1469 merges (merge `origin/main` first); otherwise push only. `scroll.patch` (defect 1 diff) written outside the repo.**
