# fix(pages): an agent-written reply is signed by the agent, not « Moi »

## Objective
- [x] Show the agent as author of an AI-written comment, approved or not; « Moi » only for messages the person wrote.

## Scope / Guardrails
- [x] Use `tmp/pages-split` on `fix/pages-agent-author` based on `origin/main`.
- [x] Change no layout; syntax checks only locally, GitHub runs the tests.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/shell/svelte/src/comment-labels.ts`
  - [x] `packages/pages/shell/svelte/src/selection/Byline.svelte`
  - [x] `packages/pages/shell/svelte/src/selection/Panel.svelte`
  - [x] `packages/pages/shell/svelte/src/selection/ThreadDetail.svelte`
  - [x] `packages/pages/tests/comment-labels.test.ts`
  - [x] `packages/pages/tests/comments-approve.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, locks, `packages/pages/.shots/`
- [x] **Conditional Paths**:
  - [x] None.

## Feedback Loop
- [x] Keep the « non validé » state and the approval title true for an approved agent message.
- [x] Cover the author label in the unit test and the owner view in the approval browser test.

## AI Flaky tests
- [x] Use deterministic fixtures with no AI provider.

## Orchestration Mode (AI-selected)
- [x] Single branch, one commit, one pull request to `main`.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Agent author label in the byline, with its tests**
