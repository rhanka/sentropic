# Feature: Comment origin and approval screens

## Objective
- [x] Deliver A3, A5 and A6 in the shared Pages reader panel.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/core/src/review/origin.ts`
  - [x] `packages/pages/server/comments/comments.ts`
  - [x] `packages/pages/tests/comments-mcp-write.test.ts`
  - [x] `packages/pages/shell/svelte/src/**`
  - [x] `packages/pages/tests/comment-labels.test.ts`
  - [x] `packages/pages/tests/comments-ui.test.ts`
  - [x] `packages/pages/tests/reader-commit.test.ts`
  - [x] `packages/pages/tests/reader-drafts.test.ts`
  - [x] `packages/pages/tests/comments-approve.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `**/Makefile`
  - [x] `**/Dockerfile*`
  - [x] `**/docker-compose*.yml`
  - [x] `**/ci.yml`
  - [x] `scripts/ci/**`
- [x] **Conditional Paths**:
  - [x] None.

## Feedback Loop
- [x] Integrate the draft retention and listing behavior from PR 1411.
- [x] Refresh edited comment origin and approval time from the saved revision (PR 1414 M1).
- [x] Explain invisible characters, include seconds in approval button names, and match lone CR line breaks (PR 1414 m3–m5).
- [x] Keep recorded approvals visible during list failures, refresh after declined approvals, and protect the panel while approval is pending (PR 1414 m1–m2).
- [x] Clear the resumed draft announcement on focus and surface the next kept draft (PR 1414 m6).

## Orchestration Mode
- [x] Single screen branch with the drafts and comment-origin histories merged.

## Plan / Todo
- [x] Offer direct draft access when refreshed AI text or approval changes the comments.
- [x] Remove the unused pin positioning function.
- [x] Confirm approval against the same words across LF and CRLF, preserving edited attribution.
- [x] A3. Map the latest revision to localized origin labels and test the labels and reader view.
- [x] A5. Approve the displayed text and revision through the reader client and test stale requests.
- [x] A6. Add the owner action, status, and focus behavior.
- [x] Add browser coverage for the origin and approval states.
- [x] Cover failed and duplicate approvals, closed threads, and direct access to retained drafts.
- [x] Wait for the French composer field before checking its localized controls.
- [x] Capture all requested states at 390 px and 1440 px in both themes.
- [ ] GitHub runs the container-backed browser and database tests.
