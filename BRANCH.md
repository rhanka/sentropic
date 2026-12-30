# Feature: Remote conductor on the repository line

## Objective
- [x] Implement S1 of SEAT.md sections 6 and 7 in the Remote pane.

## Scope / Guardrails
- [x] Use `tmp/conductor-line` on `feat/remote-conductor-line` based on PR 1443.
- [x] Use synthetic fixtures, ES2022, and isolated Node checks locally.
- [x] Keep GitHub verification pending until integration. No local container, browser, install, full suite, push or delegated agent.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/chat-ui/src/pane/PaneTree.svelte`
  - [x] `packages/chat-ui/src/pane/props.ts`
  - [x] `packages/chat-ui/tests/pane-tree.dom.spec.ts`
  - [x] `packages/remote/src/ui/catalogue/below.ts`
  - [x] `packages/remote/src/ui/catalogue/pane.ts`
  - [x] `packages/remote/src/ui/shell/header.css`
  - [x] `packages/remote/tests/fleet-ui.test.ts`
  - [x] `packages/remote/tests/browser-gate/pane.browser.ts`
  - [x] `packages/remote/equivalence.json`
  - [x] `packages/remote/package.json`
  - [x] `packages/remote/tests/image-contract.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/cluster-mesh/**`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] BR3012s-EX1 permits `.github/workflows/ci.yml` to upload synthetic pane captures from the existing browser gate. Rollback removes the upload step.
- [x] Register the inherited `src/ui/chat/delivery.ts` addition so the Remote relocation gate covers every source file.
- [ ] The checkout candidate stays at chat-ui 1.5.0. The owner retains the npm release decision required by the generic PR version gate.

## AI Flaky tests
- [x] Use synthetic fixtures with no AI provider.

## Orchestration Mode (AI-selected)
- [x] Single branch for the S1 page changes and their gates.

## UAT Management (in orchestration context)
- [ ] Inspect the GitHub artifact at 390 and 1440 px in light and dark after integration.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the repository rules and SEAT.md and check the worktree and PR base.
  - [x] Identify the existing Remote and chat-ui checks and select the GitHub browser lane.
- [x] **Lot 1 — Repository line**
  - [x] Render and activate the lead from the repository line in `PaneTree.svelte`.
  - [x] Place the unique conductor, preserve descendants and account for selection, search and folded counts in the Remote catalogue.
  - [x] Preserve repository typography, hover and guide alignment in `header.css`.
- [ ] **Lot 2 — Tests and browser evidence**
  - [x] Update `fleet-ui.test.ts` for structure, labels, search, inactive sessions and seat changes.
  - [x] Update `pane-tree.dom.spec.ts` for disclosure, keyboard focus, activation and keyed updates.
  - [x] Extend `pane.browser.ts` for 44 px touch targets and the four pane states in both sizes and themes.
  - [ ] Run the Remote and chat-ui DOM tests and verify the pane screenshot artifact in GitHub Actions.
- [x] **Lot 3 — Local validation and handoff**
  - [x] Verify the scope, equivalence manifest and candidate archive pin.
  - [x] Verify the production pane and its focus behavior with an isolated Node DOM check.
