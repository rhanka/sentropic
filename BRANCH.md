# Feature: Public access for Pages

## Objective

- [x] Supply authorized page lists and the sharing dialog with public visibility data.
- [x] Deliver the approved public-access controls and wire browser screenshot capture.
- [ ] A signed follow question tells whether a comment of the page owner waits, with no text and no new secret.
- [ ] Identical simultaneous comment readings of one person in one session are shared; at most three store readings at a time per pod.
- [ ] A person can judge and approve a page deletion asked by an AI, in French or English; the AI never approves.
- [ ] Server and reader: a comment reaches the session by itself, the page shows who listens, and the owner can stop it.

## Scope / Guardrails

- [x] Work in `tmp/public-access-ui` on `feat/public-access-ui`.
- [x] Deliver the design and report in the handoff directory.
- [x] Preserve existing visibility decisions and the confirmation flow.
- [x] Reserve screen changes for the approved mockup.
- [x] Use named staging and Make commits under 150 changed lines.
- [x] Leave runtime validation to GitHub Actions for this handoff.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/core/src/ports/pages.ts`
  - `packages/pages/server/app.ts`
  - `packages/pages/server/router.ts`
  - `packages/pages/server/v1/artifact-routes.ts`
  - `packages/pages/server/v1/artifacts.ts`
  - `packages/pages/server/v1/moderation.ts`
  - `packages/pages/server/v1/public-pages.ts`
  - `packages/pages/server/v1/visibility-page.ts`
  - `packages/pages/server/v1/visibility-tool.ts`
  - `packages/pages/tests/public-access-data.test.ts`
  - `packages/pages/tests/public-versions.test.ts`
  - `packages/pages/tests/visibility-page.test.ts`
  - `packages/pages/core/src/public-access-copy.ts`
  - `packages/pages/server/v1/plain-screens.ts`
  - `packages/pages/server/v1/delete-page.ts`
  - `packages/pages/shell/svelte/build.mjs`
  - `packages/pages/shell/svelte/src/api.ts`
  - `packages/pages/shell/svelte/src/main.ts`
  - `packages/pages/shell/svelte/src/public-access.ts`
  - `packages/pages/shell/svelte/src/CompactPageRow.svelte`
  - `packages/pages/shell/svelte/src/GeneralAccess.svelte`
  - `packages/pages/shell/svelte/src/PersonalPages.svelte`
  - `packages/pages/shell/svelte/src/PublicAccessDialog.svelte`
  - `packages/pages/shell/svelte/src/DialogActions.svelte`
  - `packages/pages/shell/svelte/src/ConfirmationDialog.svelte`
  - `packages/pages/shell/svelte/src/App.svelte`
  - `packages/pages/shell/svelte/src/ArtifactPublication.svelte`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/shell/svelte/src/selection/ThreadDetail.svelte`
  - `packages/pages/shell/svelte/src/Sharing.svelte`
  - `packages/pages/shell/svelte/src/compact-page-list.css`
  - `packages/pages/shell/svelte/src/style.css`
  - `packages/pages/tests/public-access-ui.test.ts`
  - `packages/pages/tests/public-access-browser.test.ts`
  - `packages/pages/tests/public-access-screenshots.test.ts`
  - `packages/pages/tests/page-list.test.ts`
  - `packages/pages/tests/plain-screens.test.ts`
  - `packages/pages/tests/mcp-visibility.test.ts`
  - `packages/pages/tests/reader-cross-bundle.test.ts`
  - `packages/pages/tests/fixtures/v0/public-access.ts`
  - `packages/pages/Makefile`
  - `.github/workflows/ci.yml`
  - `scripts/ci/ci-dag.test.mjs`
  - `scripts/ci/ci-unit-graph.test.mjs`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `packages/remote/tests/repository/ci-workflow.repo-test.ts`
  - `packages/pages/server/comments/comment-follow.ts`
  - `packages/pages/server/comments/page-writes.ts`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/server/comments/read-retry.ts`
  - `packages/pages/server/comments/read-share.ts`
  - `packages/pages/server/comments/read-gate.ts`
  - `packages/pages/server/comments/read.ts`
  - `packages/pages/server/comments-authority-v0.ts`
  - `packages/pages/server/v1/follow-question.ts`
  - `packages/pages/server/v1/follow-rows.ts`
  - `packages/pages/server/v1/follow-service.ts`
  - `packages/pages/server/v1/comments-authority.ts`
  - `packages/pages/server/v1/comments-tool.ts`
  - `packages/pages/server/options.ts`
  - `packages/pages/docs/mcp.md`
  - `packages/pages/deploy/v1/k8s/base/ingress.yaml`
  - `packages/pages/shell/**`
  - `packages/pages/tests/**`
  - `apps/joint/src/config.ts`
  - `apps/instance/uses/pages.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.track/**`
  - `tmp/conductor-perf/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/pages/server/v1/migrations/**`
  - `.github/workflows/**`
- **Exception process**:
  - Declare a BRxx-EXn exception in the feedback loop with reason, impact and rollback before changing scope.

## Feedback Loop

- [x] Owner approved the Design System mockup on December 30.
- [x] BRPA-EX1 allows the named shell, tests and CI paths for the approved screen and screenshot artifact. The existing Pages PostgreSQL lane runs the browser tests. Roll back the screen and artifact commits independently of the data handoff.
- [x] Keep screenshot capture and upload on the main PostgreSQL shard and check both shard invocations.
- [x] Correct the API and shell types, keep select focus after Escape, and apply the December 30 confirmation and copy decisions.
- [x] BR1414-EX1 allows `packages/pages/server/router.ts` and `packages/pages/server/app.ts` for the follow address and its wiring; rollback: revert the wiring lines.
- [x] BR1414-EX2 allows `packages/pages/docs/mcp.md` so the tool document names `waiting` and the follow tool; rollback: revert.
- [x] BR1414-EX3 allows `packages/pages/deploy/v1/k8s/base/ingress.yaml` so the follow address is public on the site host like `api/comments`; rollback: remove the alternative.
- [x] BR1414-EX4 allows `packages/pages/shell/svelte/src/**` for the listener display and stop; rollback: revert the shell commits.
- [x] BR1414-EX5 allows `apps/joint/src/config.ts` and `apps/instance/uses/pages.ts` for the `PAGES_FOLLOW_SENDING` operator switch; rollback: remove the accepted name in each list.
- [x] BR1414-EX6 allows `packages/pages/Makefile` and `.github/workflows/ci.yml` for the `comment-follow-screenshots` artifact, opt-in only; rollback: remove the two blocks and the upload step.
- [x] BR1414-EX7 allows `packages/remote/tests/repository/ci-workflow.repo-test.ts` whose pipeline contract compares the whole `test-pages-db` command; rollback: remove the variable from the workflow and the expectation together.

## AI Flaky tests

- [x] This lot adds deterministic HTTP and database coverage.

## Orchestration Mode (AI-selected)

- [x] Single branch with one final validation cycle.

## UAT Management (in orchestration context)

- [ ] Compare the screenshots at 390 and 1440 pixels in both themes after the GitHub browser run.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and design**
  - [x] Verify the isolated branch using the host harness and read the requirements.
  - [x] Write the one-page public access design.
- [x] **Lot 1 — Server data**
  - [x] Read visibility with owned and admin list rows and preserve list membership.
  - [x] Include public state for named shares in the Artifacts list.
  - [x] Add owner-only opening eligibility to the existing visibility data.
  - [x] Cover page states, named sharing and opening quota in `packages/pages/tests/public-access-data.test.ts`.
  - [x] Cover suspension in `packages/pages/tests/public-versions.test.ts` and the visibility JSON response in `packages/pages/tests/visibility-page.test.ts`.
- [ ] **Lot 2 — Validation**
  - [x] Verify the branch scope and patch whitespace locally.
  - [x] Record the response contract and open validation in the handoff report.
  - [ ] Run the Pages typecheck and PostgreSQL suite in GitHub Actions.
- [x] **Lot 3 — Approved screen**
  - [x] Render public-access states and reuse the visibility confirmation from sharing and the list.
  - [x] Apply the four phone layout and focus changes.
  - [x] Cover visibility presentation in `public-access-ui.test.ts`.
  - [x] Add both confirmation entry points and the named reader to `public-access-browser.test.ts`.
  - [x] Wire the mockup states in `public-access-screenshots.test.ts` to upload from the Pages lane.
  - [x] Run the CI DAG and publishable wiring checks locally.
- [x] **Comment follow (joined branch)**
  - [x] Waiting counts per person and thread, follow question, rows, service and tool.
  - [x] Shared comment readings, access gate and idle retry.
  - [x] Human confirmation page for an AI-asked page deletion.
  - [x] Person parameter and agent icon screen with opposed Valider/Annuler buttons.
  - [x] Independent review of the joined branch (this handoff).
  - [ ] CI green, database suite included (`make test-pages`, `test-pages-db`).
