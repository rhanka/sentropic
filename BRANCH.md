# Feature: Identical comments reads shared per reader, store reads gated at three (Pages side)

## Objective
- [ ] Simultaneous identical listing reads of one reader in one session run as shared generations, after each member's own rights check, with nothing kept after a generation settles.
- [ ] At most three store reads at a time per pod, in arrival order; a failed read is made again only when the gate is idle.
- [ ] Pages only: no limit, pool or timeout raised, writes never wait behind the gate, nothing published.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/capture` on branch `feat/pages-comments-speed`, on top of `feat/pages-comment-follow`.
- [x] No migration, no new dependency, no package version change, no mesh change and no publish in this delivery.
- [x] Make-only workflow, no direct Docker commands. Root workspace left untouched; tests run in CI on dedicated environments, never `ENV=dev`.
- [x] All new code text in English.
- [x] `tmp/mesh-levels` and `tmp/conductor-perf` are never touched: other builders work there at the same time.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/comments/read-retry.ts`
  - [x] `packages/pages/server/comments/read-share.ts`
  - [x] `packages/pages/server/comments/read-gate.ts`
  - [x] `packages/pages/server/comments/read.ts`
  - [x] `packages/pages/server/comments/comments.ts`
  - [x] `packages/pages/server/v1/comments-authority.ts`
  - [x] `packages/pages/server/comments-authority-v0.ts`
  - [x] `packages/pages/tests/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `packages/cluster-mesh/**`
  - [x] `tmp/mesh-levels/**`
  - [x] `tmp/conductor-perf/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] No scope exception: every changed path is in Allowed Paths above.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one server change built beside the workstation one; it meets the follow branch only through the shared contract.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: no new screen here; the reader page shows the state after the next merge.

## Plan / Todo (lot-based)
- [x] **P0 — Stopped-read cause**
  - [x] `read-retry.ts`: share the failure slot with `withinReadTime`; a stopped read logs its noted SQLSTATE.
  - [x] `tests/comments-read-retry.test.ts`: timeout log carries `57014`, not null.
- [x] **P1a — Share core**
  - [x] `read-share.ts`: one generation per key, started generations never joined, fresh body per waiter, entry deleted on settle.
  - [x] `tests/comments-read-share.test.ts`: fake deferred store, no real waiting.
- [x] **P1b — Share wiring**
  - [x] `shareId` from the two browser authorities only; key adds scope, resource triple, raw query; listing tails only.
  - [x] `tests/comments-parallel-reads.test.ts`: separation cases and write-then-read.
- [x] **P2 — Gate core**
  - [x] `read-gate.ts`: at most three inside, FIFO, slot held until the work settles.
  - [x] `tests/comments-read-gate.test.ts`: cap, order, abort while queued and while running.
- [x] **P3 — Gate and idle retry**
  - [x] `read-retry.ts`, `comments.ts`: acquire per attempt; retry only when the gate is idle; writes bypass.
  - [x] Extend the gate and retry tests; parallel-reads cases.
- [ ] **Lot N — Final validation**
  - [ ] Independent review of the branch.
  - [ ] CI green, database suite included (`make test-pages`, `test-pages-db`).
