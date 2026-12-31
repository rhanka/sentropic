# feat(remote): one line per repository, its conductor

## Objective
- [x] Open a known conductor from its repository line and keep other sessions below it.
- [x] Show guidance for a missing role, offering only the available actions while the catalogue updates.

## Scope / Guardrails
- [x] Use `tmp/conductor-line` on `feat/remote-conductor-line` based on PR 1443 at `1541373685`.
- [x] Use synthetic fixtures, ES2022, and bounded single-file Node checks locally.
- [x] Use GitHub for browser evidence and CI. No local container, browser, install, full suite or delegated agent.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `package-lock.json`
  - [x] `ui/package-lock.json`
  - [x] `packages/chat-ui/CHANGELOG.md`
  - [x] `packages/chat-ui/package.json`
  - [x] `packages/chat-ui/src/pane/PaneTree.svelte`
  - [x] `packages/chat-ui/src/pane/props.ts`
  - [x] `packages/chat-ui/tests/chat-conversation.spec.ts`
  - [x] `packages/chat-ui/tests/documents-module.spec.ts`
  - [x] `packages/chat-ui/tests/pane-tree.dom.spec.ts`
  - [x] `packages/chat-ui/tests/theme-css.spec.ts`
  - [x] `packages/remote/Dockerfile`
  - [x] `packages/remote/README.md`
  - [x] `packages/remote/src/ui/catalogue/below.ts`
  - [x] `packages/remote/src/ui/catalogue/empty.ts`
  - [x] `packages/remote/src/ui/catalogue/index.ts`
  - [x] `packages/remote/src/ui/catalogue/naming.ts`
  - [x] `packages/remote/src/ui/catalogue/pane.ts`
  - [x] `packages/remote/src/ui/catalogue/rows.ts`
  - [x] `packages/remote/src/ui/catalogue/view.ts`
  - [x] `packages/remote/src/ui/i18n/messages.ts`
  - [x] `packages/remote/src/ui/shell/header.css`
  - [x] `packages/remote/tests/fleet-ui.test.ts`
  - [x] `packages/remote/tests/catalogue-ui.test.ts`
  - [x] `packages/remote/tests/catalogue-placement.test.ts`
  - [x] `packages/remote/tests/ds-session-list.test.ts`
  - [x] `packages/remote/tests/portfolio-path.test.ts`
  - [x] `packages/remote/tests/browser-gate/pane.browser.ts`
  - [x] `packages/remote/tests/browser-gate/phone.browser.ts`
  - [x] `packages/remote/equivalence.json`
  - [x] `packages/remote/package.json`
  - [x] `packages/remote/tests/image-contract.test.ts`
  - [x] `scripts/ci/chat-ui-image.test.mjs`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/cluster-mesh/src/**`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
  - [x] `api/**`
  - [x] `apps/instance/deploy/**`
  - [x] `packages/artifacts/**`
  - [x] `packages/cluster-mesh/tests/**`
  - [x] `packages/llm-mesh/**`
  - [x] `packages/pages/tests/nginx/run.sh`
  - [x] `scripts/llm-model-equivalences/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] BR3012s-EX1 permits `.github/workflows/ci.yml` to upload synthetic pane captures from the existing browser gate. Rollback removes the upload step.
- [x] The owner approved chat-ui 1.6.0 for the conductor line. Its release metadata and Remote page archive pin are in scope.

- [x] BR3012s-EX2 joins the reviewed Claude usage lot (#1450) and compressed files lot (#1455) for one check cycle and one merge. Rollback reverts the matching merge commit.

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
  - [x] Give every repository line a neutral fallback and keep conductor labels off session rows.
  - [x] Show repository guidance, keep the previous draft and open a newly reported conductor.
  - [x] Keep a selected repository panel open through a gap in shared sessions.
  - [x] Use the revised repository messages, keep heading focus and stack conductor choices on phones.
  - [x] Title the conductor conversation with its repository and align the rail signs, disclosures and desktop choices.
- [ ] **Lot 2 — Tests and browser evidence**
  - [x] Update `fleet-ui.test.ts` for structure, labels, search, inactive sessions and seat changes.
  - [x] Update `pane-tree.dom.spec.ts` for disclosure, keyboard focus, activation and keyed updates.
  - [x] Extend `pane.browser.ts` for 44 px touch targets and the four pane states in both sizes and themes.
  - [x] Capture the open conductor, missing conductor, missing roles, two claims and away workstation at 390 and 1440 px in light and dark.
  - [x] Check the S1 design details in `pane.browser.ts`, including repository alignment, visible signs and a whole 12-character name.
  - [ ] Run the Remote and chat-ui DOM tests and verify the pane screenshot artifact in GitHub Actions.
  - [x] Cover the guidance, conflicts, offline behavior and keyboard focus in the Remote tests.
  - [x] Verify the published role opens the repository lead in the portfolio integration fixture.
  - [x] Register the scoped disclosure spacer and design-system name hook with the theme drift guard.
  - [x] Locate the focused session by its title within the design-system button’s accessible name.
  - [x] Type the fallback renderer against its button element for the Remote package build.
  - [x] Refresh the relocation digest of the catalogue test after its repository assertions change.
  - [x] Publish the capture fixture’s shares through the workspace that the browser test verifier recognizes.
  - [x] Wait for the conversation to render before capturing it and verify the away repository title uses a muted color.
  - [x] Check all four repository panels for absent commands and verify the focused heading and phone choice layout.
  - [x] Cover repository conversation headers, equal choices, shared sign columns, disclosures and workstation-provided roles in the browser fixture.
  - [x] Publish ordered catalogue snapshots and check the repository caption, its two text widths and keyboard focus.
- [x] **Lot 3 — Local validation and handoff**
  - [x] Verify the scope, equivalence manifest and candidate archive pin.
  - [x] Verify the production pane and its focus behavior with an isolated Node DOM check.
  - [x] Synchronize chat-ui 1.6.0 across the active locks, version checks and guarded Remote page archive.
