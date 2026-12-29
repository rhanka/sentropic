# Feature: Comment origin and approval screens

## Objective
- [x] Deliver A3, A5 and A6 in the shared Pages reader panel.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/shell/svelte/src/**`
  - [x] `packages/pages/tests/comment-labels.test.ts`
  - [x] `packages/pages/tests/comments-ui.test.ts`
  - [x] `packages/pages/tests/reader-commit.test.ts`
  - [x] `packages/pages/tests/comments-approve.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `**/Makefile`
  - [x] `**/Dockerfile*`
  - [x] `**/docker-compose*.yml`
  - [x] `**/ci.yml`
  - [x] `scripts/ci/**`
  - [x] `packages/pages/server/**`
- [x] **Conditional Paths**:
  - [x] None.

## Feedback Loop
- [x] Skip the drafts merge following the conflict in BRANCH.md.
- [x] Keep origin and approval changes off draft submission lines. The reader row and draft post types are adjacent, so a future merge must retain both declarations.

## Orchestration Mode
- [x] Single screen branch based on `origin/feat/pages-comment-origin`.

## Plan / Todo
- [x] A3. Map the latest revision to localized origin labels and test the labels and reader view.
- [x] A5. Approve the displayed text and revision through the reader client and test stale requests.
- [x] A6. Add the owner action, status, and focus behavior.
- [x] Add browser coverage for the origin and approval states.
- [x] Capture all requested states at 390 px and 1440 px in both themes.
- [ ] GitHub runs the container-backed browser and database tests.
