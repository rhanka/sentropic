# Feature: Follow the conductor seat and integrate offline comments

## Objective
- [x] Project the read-only conductor seat onto the shared terminal catalogue.

## Scope / Guardrails
- [x] Work in `tmp/claude-questions` from `origin/main`.
- [x] Use temporary fixtures, syntax checks on the host and GitHub Actions on the draft pull request.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/comments/**`
  - [x] `packages/remote/tests/fleet-ui.test.ts`
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/remote/package.json`
  - [x] `packages/remote/tests/portfolio-path.test.ts`
  - [x] `packages/remote/tests/portfolio-path-limits.test.ts`
  - [x] `packages/remote/tests/fixtures/portfolio/desk.ts`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `packages/pages/shell/svelte/host.ts`
  - [x] `packages/pages/shell/svelte/build.mjs`
  - [x] `packages/pages/shell/svelte/assets/**`
  - [x] `packages/pages/tests/installability.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/remote/src/**`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
  - [x] `packages/remote/Makefile`
  - [x] `scripts/ci/ci-expected-results.test.mjs`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop

- [x] BRJOIN-EX1. Integrate the offline comments lot so the API can qualify both packages together. Adds the Comments package scope and keeps the existing Mesh packaging scope. Rollback is a revert of the comments merge and the joint qualification commits.

- [x] BR1457-EX2. Order Comments publication after Cluster Mesh when both candidates publish, so the widened peer range ships first. Comments-only publications retain their existing gate. The workflow contract tests cover the dependency for joint publication and the independent Comments path. Rollback is reverting the dependency, condition and assertions.

- [x] BR1457-EX3. Add Git to the disposable Remote test images so the wire and page tests use real linked worktrees. Production images keep their current base. Rollback is reverting the test container setup and Git fixture together.

- [x] BR1457-EX4. Join the reviewed installable Pages change so both merge after one test cycle. Adds its shell assets, head and test file. Rollback is a revert of that merge.

## AI Flaky tests

- [x] Use synthetic sessions and files for offline verification.

## Orchestration Mode (AI-selected)

- [x] Use the integrated workstation branch.

## UAT Management (in orchestration context)

- [ ] Verify repository routing after the page dependency lands.

## Plan / Todo (lot-based)
- [ ] **Lot JOIN — Comments and conductor**
  - [x] Add qualification coverage for the packed Comments and Mesh pair.
  - [x] Check the installed root exports and archive integrity in `comments-tuple.spec.ts` and `lock-integrity.spec.ts`.
  - [x] Validate API image pruning in Actions (run 53051060211).
  - [x] Cover the comments import and damaged-storage review findings.
  - [x] Keep imported messages in their original threads and accept cross-thread deletions.
  - [x] Keep the first completed repository and parent reading when a session exits between polls.
  - [x] Open the conductor in a new conversation from its repository line.
  - [x] Separate Git placement from seat election and cover author, metadata and persistence conflicts.
  - [x] Resolve the packed Comments candidate in the working lock before checking its integrity.
- [x] **Lot 0 — Muse fixture**. Synchronize process lifetime in `muse-process.spec.ts`.
- [x] **Lot R — Workstation**
  - [x] Batch read-only elections with one journal, registry and presence snapshot.
  - [x] Retain the proven holder after grant expiry for catalogue display.
  - [x] Read seats off the catalogue thread.
  - [x] Map the seat snapshot to shared terminal rows.
  - [x] Verify seat transfer, terminal renewal, expiry and unread state in `conductor-view.spec.ts`.
  - [x] Verify consent, reader failure, grouping and wire projection in `portfolio-names.spec.ts`, `portfolio-facts.spec.ts`, `portfolio-placement.spec.ts`, `catalogue-placement.spec.ts` and `placement-wire.spec.ts`.
  - [x] Record new sources in the trunk ownership coverage.
- [x] **Lot R2 — Review corrections**
  - [x] Add installed worker and 60-repository qualification in `seats-consumer.spec.ts`.
  - [x] Bound proof retention and refresh placement on journal changes in `portfolio-facts.spec.ts`.
  - [x] Check holder continuity, release and isolated Git reads in `conductor-view.spec.ts`.
  - [x] Check capture proof and seat-derived roles independently in `kernel-gate.spec.ts`.
- [x] **Lot R3 — Seat refresh**
  - [x] Keep a running conductor through a short journal refresh and publish a seat move in one repository batch.
  - [x] Verify refresh, failure and contested claims with distinct agent and tool identities.
  - [x] Include the seat worker in Remote's compiled workstation entry point.
  - [x] Document reconnect behavior after an agent restart.
  - [x] Use a journal seat in `portfolio-path.test.ts` and `portfolio-path-limits.test.ts` while preserving the placement and frame assertions.
- [x] **Lot R4 — Remote catalogue limits**
  - [x] Check the fully placed page snapshot and the workstation updates that supplied it.
- [ ] **Version and final validation**
  - [x] Align published package metadata, pins and packaging fixture locks.
  - [x] Run targeted workstation checks.
  - [ ] Check Actions for the draft pull request.
