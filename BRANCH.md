# Feature: Page comments reach the session, read faster, and a page deletion can be confirmed (Pages side)

## Objective
- [ ] A signed follow question tells whether a comment of the page owner waits, with no text and no new secret.
- [ ] Identical simultaneous comment readings of one person in one session are shared; at most three store readings at a time per pod.
- [ ] A person can judge and approve a page deletion asked by an AI, in French or English; the AI never approves.
- [ ] Server and reader: a comment reaches the session by itself, the page shows who listens, and the owner can stop it.
- [x] Ship the compact Pages list approved on 29 December, with direct opening, row actions, and dialog-based publishing.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/mesh-levels` on branch `feat/pages-comment-follow`, on top of `feat/pages-comment-origin`.
- [x] No migration, no new dependency, no package version change. The follow rows reuse `pages_app.reader_sessions`.
- [x] Make-only workflow, no direct Docker commands. Root workspace left untouched; tests run in CI on dedicated environments, never `ENV=dev`.
- [x] All new code text in English; the page texts of S6 (later) in French and English as the existing code does.
- [x] `tmp/conductor-perf` is never touched: another builder works there at the same time.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/comments/comment-follow.ts`
  - [x] `packages/pages/server/comments/page-writes.ts`
  - [x] `packages/pages/server/comments/comments.ts`
  - [x] `packages/pages/server/v1/follow-question.ts`
  - [x] `packages/pages/server/v1/follow-rows.ts`
  - [x] `packages/pages/server/v1/follow-service.ts`
  - [x] `packages/pages/server/v1/comments-authority.ts`
  - [x] `packages/pages/server/v1/comments-tool.ts`
  - [x] `packages/pages/server/v1/artifact-routes.ts`
  - [x] `packages/pages/server/comments/read-retry.ts`
  - [x] `packages/pages/server/comments/read-share.ts`
  - [x] `packages/pages/server/comments/read-gate.ts`
  - [x] `packages/pages/server/comments/read.ts`
  - [x] `packages/pages/server/comments-authority-v0.ts`
  - [x] `packages/pages/shell/**`
  - [x] `packages/pages/tests/**`
  - [x] `package-lock.json`
  - [x] `packages/remote/equivalence.json`
  - [x] `packages/remote/package*.json`
  - [x] `packages/remote/src/ui/chat/**`
  - [x] `packages/remote/src/ui/ds/contract.ts`
  - [x] `packages/remote/src/ui/ds/reading.ts`
  - [x] `packages/remote/tests/browser-gate/**`
  - [x] `packages/remote/tests/chat-markdown.test.ts`
  - [x] `packages/remote/tests/repository/ci-workflow.repo-test.ts`
  - [x] `.github/workflows/ci.yml`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `tmp/conductor-perf/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] `BR1414-EX1`: `packages/pages/server/router.ts`, `packages/pages/server/app.ts`; reason: the follow address and its wiring (counter, service, comments option) live there; impact: routing and construction only, no other route changes; rollback: revert the wiring lines.
- [x] `BR1414-EX2`: `packages/pages/docs/mcp.md`; reason: the document of the tools must name `waiting` and the follow tool; impact: text only; rollback: revert.
- [x] `BR1414-EX3`: `packages/pages/deploy/v1/k8s/base/ingress.yaml`; reason: the follow address is public on the site host like `api/comments`, which the same rule already lists; impact: one `api/follow` alternative in that rule only, overlays replace the host argument unchanged; rollback: remove the alternative.
- [x] `BR1414-EX4`: `packages/pages/shell/svelte/src/**`; reason: the reader shows who listens and the stop (screens S6); impact: one line under the panel title and one repeated question; rollback: revert the shell commits.
- [x] `BR1414-EX5`: `apps/joint/src/config.ts`, `apps/instance/uses/pages.ts`; reason: the operator must be able to set `PAGES_FOLLOW_SENDING`; impact: one accepted name in each list; rollback: remove it.
- [x] `BR1414-EX6`: `packages/pages/Makefile`, `.github/workflows/ci.yml`; reason: the `comment-follow-screenshots` artifact of the database gate, as for public access; impact: opt-in `PAGES_FOLLOW_SCREENSHOTS=1` only; rollback: remove the two blocks and the upload step.
- [x] `BR1414-EX7`: `packages/remote/tests/repository/ci-workflow.repo-test.ts`; reason: the pipeline contract test compares the whole `test-pages-db` command, which now carries `PAGES_FOLLOW_SCREENSHOTS=1` (EX6); impact: one expected command string only; rollback: remove the variable from the workflow and this line together.
- [x] `BR1414-EX8`: `packages/remote/src/ui/chat/**`, `packages/remote/tests/browser-gate/**`; reason: the Design System points on the Remote question card ship in the same image; impact: spacing, alignment and button width only; rollback: revert the merge of `fix/remote-bar-look`.
- [x] `BR1414-EX9`: `.github/workflows/ci.yml`; reason: `ci-capacity-receipts` waited for a runner in a cancelled run and held the next one; impact: no receipt for a cancelled run; rollback: remove the `!cancelled()` condition.
- [x] `BR1414-EX10`: `apps/instance/deploy/OPERATOR.md`; reason: the operator must know the exact value and the rollback of `PAGES_FOLLOW_SENDING`; impact: text only; rollback: revert.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one server change built beside the workstation one; they meet only in the shared contract.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: no new screen here; S6a/S6b show the state after the next merge.

## Plan / Todo (lot-based)
- [x] Verify Remote Markdown display and reading anchors for integration into `feat/pages-comment-follow-merge`.
- [x] Coalesce streaming Markdown updates and render the final text immediately.
- [x] Bound Markdown work per section and preserve neighboring formatting when a block falls back to plain text.
- [x] Format shortcut link labels and check the cost of 60,000-character streaming updates.
- [x] **Lot 1 — What waits (S1)**
  - [x] `waitingComments`: owner page comments, unanswered, unclosed, under 7 days; `waiting` filter of the list tool.
- [x] **Lot 2 — The question (S2a)**
  - [x] `follow-question.ts`: pure form, time and signature checks in contract order.
- [x] **Lot 3 — Who follows (S2b)**
  - [x] `follow-rows.ts`: accept (7 days, 10 pages), find, stop, in `reader_sessions` rows.
- [x] **Lot 4 — The owner without a sign-in (S3a)**
  - [x] `openAsPrincipal` and `listArtifactCommentsAsPrincipal`, read-only.
- [x] **Lot 5 — The counter (S3b)**
  - [x] `page-writes.ts`; one count per settled non-read grant.
- [x] **Lot 6 — The memory (S3c)**
  - [x] `follow-service.ts`: one shared reading per page, last values kept, `stored` rules.
- [x] **Lot 7 — The address (S3d)**
  - [x] `GET /api/follow/<artifactId>` before sign-in and same-origin checks.
- [x] **Lot 8 — The tool (S4)**
  - [x] `artifacts_comments_follow`: write scope, page owner only.
- [x] **Lot 9 — Stop and state (S5)**
  - [x] `POST /api/comments/<artifactId>/follow`; `follow` field of `/context` for the owner.
- [x] **Speed P0 — Stopped-read cause**
  - [x] `read-retry.ts`: share the failure slot with `withinReadTime`; a stopped read logs its noted SQLSTATE.
  - [x] `tests/comments-read-retry.test.ts`: timeout log carries `57014`, not null.
- [x] **Speed P1a — Share core**
  - [x] `read-share.ts`: one generation per key, started generations never joined, fresh body per waiter, entry deleted on settle.
  - [x] `tests/comments-read-share.test.ts`: fake deferred store, no real waiting.
- [x] **Speed P1b — Share wiring**
  - [x] `shareId` from the two browser authorities only; key adds scope, resource triple, raw query; listing tails only.
  - [x] `tests/comments-parallel-reads.test.ts`: separation cases and write-then-read.
- [x] **Speed P2 — Gate core**
  - [x] `read-gate.ts`: at most three inside, FIFO, slot held until the work settles.
  - [x] `tests/comments-read-gate.test.ts`: cap, order, abort while queued and while running.
- [x] **Speed P3 — Gate and idle retry**
  - [x] `read-retry.ts`, `comments.ts`: acquire per attempt; retry only when the gate is idle; writes bypass.
  - [x] Extend the gate and retry tests; parallel-reads cases.
- [x] **Deletion 1 — Human confirmation page**
  - [x] FR/EN page from `Accept-Language` (FR default): escaped linked page title, what is lost (comments included), minutes left, current version, signed-in confirmation only, way back to `/`.
  - [x] `Cache-Control: no-store` and `Referrer-Policy: same-origin`; browser navigations get question/allowed/gone/sign-in pages, fetch clients keep 204 and JSON codes; Origin and Sec-Fetch-Site checks unchanged.
  - [x] Tests in `packages/pages/tests/artifact-routes.test.ts`, real click included.
- [x] **Deletion 2 — Recipe where the model reads it**
  - [x] `instructions` of the `initialize` result with the full simple cycle; the user alone approves a deletion, never the model.
  - [x] Same worked cycle in `packages/pages/docs/mcp.md`.
  - [x] Test on the `initialize` instructions.
- [x] **Deletion 3 — Truthful schemas, same-key retry**
  - [x] Pages-local `required` lists of `artifacts_publish`, `artifacts_delete`, `artifacts_revert` in `tools/list`; owner told that claude.ai drops "Always allow" once for these four tools (the three schemas plus the `artifacts_ensure` description).
  - [x] Delete double bound to the first key; retry with the same key; a different key with that reference gets `confirmation_invalid` (403, no new link).
  - [x] Real-database proof in `packages/pages/tests/artifacts-host.test.ts`: same key, same reference; another key refused.
- [x] **Compact list (from `origin/main`, PR feat/pages-compact-list)**
  - [x] Render linked title and publication date, with an unpublished state; compact rows, responsive actions, dialog publishing.
  - [x] Localize publishing and managed-access errors and dates in French and English.
  - [x] Covered by `tests/page-list.test.ts`; shell exercised at 360, 390 and 1440 px in both languages and themes.
- [ ] **Lot 1 finish — Person parameter and icon screen (DESIGN-3 section 4)**
  - [x] Server: a person parameter for waiting/stamping, per-person follow rows and stop, tool words for that person.
  - [x] Screen: one agent icon and its menu on the panel title line; short status words in tu form; opposed Valider/Annuler buttons.
  - [x] Tests: two people on one page, browser test of the icon/menu with 390/1440 light/dark screenshots as CI artifact.
  - [x] Switch `PAGES_FOLLOW_SENDING` off proves the page unchanged (no display state, no icon).
- [ ] **Lot N — Final validation**
  - [ ] Independent review of the branch.
  - [ ] CI green, database suite included (`make test-pages`, `test-pages-db`).
