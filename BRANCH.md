# Feature: Stabilize Pages load and Text-tool selection tests

## Objective
Replace the fixed 10 s wall-clock limit in `packages/pages/tests/public-rules-load.test.ts` with a machine-speed-independent linearity check, and wait for the newly armed Text tool's visible hover before clicking in `packages/pages/tests/fixtures/any-page/gestures.ts`.

## Scope / Guardrails
- Scope limited to `packages/pages/tests/public-rules-load.test.ts`, `packages/pages/tests/fixtures/any-page/gestures.ts`, and `BRANCH.md`.
- Worktree isolated at `tmp/comment-follow` on branch `fix/pages-load-test`.
- Do not modify `packages/pages/shell/svelte/src/selection/**` or `packages/pages/.shots/`.
- Never raise a limit or timeout.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/tests/public-rules-load.test.ts`
  - `packages/pages/tests/fixtures/any-page/gestures.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/shell/svelte/src/selection/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`

## Feedback Loop
- None.

## AI Flaky tests
- Not applicable (deterministic unit load test).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single focused test fix)
- [ ] **Multi-branch**
- Rationale: Single test file change in an isolated worktree.

## UAT Management (in orchestration context)
- No UI change; verified via CI.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm isolated worktree `tmp/comment-follow` on branch `fix/pages-load-test`.
  - [x] Validate scope boundaries (`Allowed/Forbidden/Conditional`).
  - [x] Read `packages/pages/tests/public-rules-load.test.ts` and `packages/pages/server/v1/public-rules.ts`.

- [x] **Lot 1 — Machine-independent linearity check**
  - [x] Update `packages/pages/tests/public-rules-load.test.ts` to measure full (4 MiB) vs quarter (1 MiB) in the same run and refuse superlinear growth (> 8x with a 50 ms floor).
  - [x] Keep verdict assertions, event-loop/RSS diagnostics, and the 120 s overall timeout.
  - [x] Verify syntax with `node --check --experimental-strip-types`.
  - [x] Verify branch and scope with `make scope-check`.

- [x] **Lot 2 — Text tool readiness wait in gesture fixture**
  - [x] Verified in `capture.js`, `port.ts`, and `ReviewCapture.svelte` that `text` emits `hover` on mouse `pointermove` and older-serial hovers are dropped/cleared.
  - [x] Wait for visible `.review-marks rect` hover from the newly armed Text tool (mouse only) within existing 1800 ms timeout and with no fixed delay in `packages/pages/tests/fixtures/any-page/gestures.ts`.
  - [x] Verify syntax with `node --check --experimental-strip-types` and scope with `make scope-check`.

- [ ] **Lot 3 — Final validation**
  - [x] Push branch and open draft PR using `BRANCH.md` as PR body.
  - [ ] Verify branch CI on the PR.
  - [ ] Remove `BRANCH.md`, push, and merge once CI is green.
