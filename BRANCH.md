# Feature: Measure linear growth in Pages public-rules load test

## Objective
Replace the fixed 10 s wall-clock limit in `packages/pages/tests/public-rules-load.test.ts` with a machine-speed-independent comparison between full (4 MiB) and quarter (1 MiB) input sizes, while keeping all verdict checks, diagnostics, and the 120 s overall timeout.

## Scope / Guardrails
- Scope limited to `packages/pages/tests/public-rules-load.test.ts` and `BRANCH.md`.
- Worktree isolated at `tmp/comment-follow` on branch `fix/pages-load-test`.
- Do not modify `packages/pages/shell/svelte/src/selection/**` or `packages/pages/.shots/`.
- Never raise a limit or timeout.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/tests/public-rules-load.test.ts`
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

- [ ] **Lot 2 — Final validation**
  - [x] Push branch and open draft PR using `BRANCH.md` as PR body.
  - [ ] Verify branch CI on the PR.
  - [ ] Remove `BRANCH.md`, push, and merge once CI is green.
