# Fix: Remote conversation focus and typography

## Objective
- [x] Keep the conversation readable through updates and match the measured desktop and phone text sizes.

## Scope / Guardrails
- [x] Use the existing Remote browser gate and design-system font.
- [x] Reserve browser execution and captures for GitHub Actions.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/remote/src/ui/chat/**`
  - [x] `packages/remote/src/ui/ds/chat-thread.ts`
  - [x] `packages/remote/src/ui/ds/drawn.ts`
  - [x] `packages/remote/src/ui/shell/header.css`
  - [x] `packages/remote/tests/browser-gate/phone.browser.ts`
  - [x] `packages/remote/tests/browser-gate/pane.browser.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`

## Feedback Loop
- [ ] GitHub Actions is pending the conductor's push.

## AI Flaky tests
- [x] No AI provider is used by the browser fixtures.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (one worktree and one integrated browser gate).

## Plan / Todo (lot-based)
- [x] **Lot 1 — Conversation focus**
  - [x] Preserve history control focus through loading and suppress the outline during programmatic focus transfers.
  - [x] Cover loading, focus restoration and keyboard entry in `packages/remote/tests/browser-gate/phone.browser.ts`.
  - [x] Retain the focus mark on window blur and restore the outline on keydown, with coverage in `packages/remote/tests/browser-gate/pane.browser.ts`.
- [ ] **Lot 2 — Responsive typography**
  - [x] Apply the desktop and phone font metrics while retaining touch target minimums.
  - [x] Cover computed styles, keyboard scrolling and narrow layouts in `packages/remote/tests/browser-gate/pane.browser.ts`.
  - [ ] Run the Remote browser gate and compare captures on GitHub.
