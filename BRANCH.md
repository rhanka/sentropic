# Fix: Agent menu of the page comments, and daily provider checks

## Objective
- [x] Apply the four Design System points on the agent menu before production.
- [x] Let the daily and hourly model checks reach the providers again.

## Scope / Guardrails
- [x] Work in `tmp/comment-follow` on `fix/pages-agent-menu` from `main`.
- [x] Change no server behavior, model, budget or timeout.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/pages/shell/svelte/src/comment-labels.ts`
  - [x] `packages/pages/shell/svelte/src/selection/Panel.svelte`
  - [x] `packages/pages/tests/comments-ui.test.ts`
  - [x] `packages/pages/tests/follow-icon.test.ts`
  - [x] `e2e/Dockerfile`
  - [x] `.github/workflows/ci-ai-daily.yml`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `api/**`, `apps/**`

## Plan / Todo (lot-based)
- [x] **Lot 1 — Agent menu**
  - [x] The tooltip gives the state alone and closes when the menu opens.
  - [x] One status line with the unread count and one action: no address, no hint, no cut word, 8 px at least above the action.
- [x] **Lot 2 — Daily checks**
  - [x] Pin the musl and SQLite packages currently served by Alpine v3.24.
  - [x] Use the pulled toolbox directly: saving and loading it in the same job recorded the wrong producer.
  - [x] Manual run 52848683153 of the daily check: three jobs of three passed.
- [ ] **Lot N — Final validation**
  - [ ] Pull request checks pass, screenshots at 390 and 1440 px read by the Design System.
  - [ ] Next scheduled live qualification builds the browser image.
