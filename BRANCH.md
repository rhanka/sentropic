# Feature: Port live Pages into packages/pages

## Objective

- [x] Port Pages from `49261f0795650ab9303ccb3d39e6138e052d4283` and make `packages/pages` its single source.

## Scope / Guardrails

- [x] Carry the committed Pages port forward in the `feat/pages-port-live` worktree.
- [x] Leave staging, commits, pushes, and container validation to the conductor.
- [x] Keep the active Pages installation files in `sentropic-apps` until the switch.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `BRANCH.md`
  - [x] `packages/pages/**`
  - [x] `apps/joint/Dockerfile`
  - [x] `apps/joint/tests/image/**`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [ ] Record the conductor's Pages and joint image validation results.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
  - [x] Integrate in the existing worktree with one final test cycle.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify the active branch and read the Pages port spec and reference trees.
- [x] **Lot 1 — Reconcile Pages**
  - [x] Resolve the merge and audit Pages against the full live tree.
  - [x] Preserve upload admission and connection-loss behavior, the shared header, mobile sharing, and reader locale.
  - [x] Carry the live reader streaming, favicon, links, page ordering, and comment workflows through their production callers.
  - [x] Preserve the standalone dependency tree and the Apache-2.0 package metadata.
- [x] **Lot 2 — Provenance and documentation**
  - [x] Record `LIVE_SOURCE` and label the joint image.
  - [x] Add image checks for the source pin and the running MCP tool list.
  - [x] Update the Pages README and deliver the conflict and parity report.
- [ ] **Lot 3 — Conductor validation**
  - [x] Typecheck and lint Pages with `ENV=test-pages-port`.
  - [x] Run `make -f packages/pages/Makefile test-pages-db ENV=test-pages-port` (512 passed; the one failing test was restored to its live version, then 8 of 8).
  - [ ] Run `make -f apps/joint/Makefile build-joint-image test-joint-image ENV=test-pages-port-live`.
  - [ ] Run the joint heap gate and both peak image gates with the slow-download workload.
  - [ ] Verify comment editing, deletion, reply, close, reopen, export, mobile sharing, and locale in the browser.
