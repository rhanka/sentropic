# Feature: A page comment reaches the session that works on the page (Pages side)

## Objective
- [ ] A signed follow question tells whether a comment of the page owner waits, with no text and no new secret.
- [ ] Server part only: commits S1 to S5 of the comment-notify design; the screens (S6a, S6b) follow after another merge.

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
  - [x] `packages/pages/tests/**`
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

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one server change built beside the workstation one; they meet only in the shared contract.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: no new screen here; S6a/S6b show the state after the next merge.

## Plan / Todo (lot-based)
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
- [ ] **Lot N — Final validation**
  - [ ] Independent review of the branch.
  - [ ] CI green, database suite included (`make test-pages`, `test-pages-db`).
