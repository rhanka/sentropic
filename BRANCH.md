# Feature: Follow the workstation conductor seat

## Objective
- [x] Project the read-only conductor seat onto the shared terminal catalogue.

## Scope / Guardrails
- [x] Work in `tmp/claude-questions` from `origin/main`.
- [x] Use temporary fixtures, focused host tests and a draft pull request.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/remote/package.json`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/remote/src/**`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop

- [x] Defer the page regression to its dependency in PR #1452.

## AI Flaky tests

- [x] Use synthetic sessions and files for offline verification.

## Orchestration Mode (AI-selected)

- [x] Use the integrated workstation branch.

## UAT Management (in orchestration context)

- [ ] Verify repository routing after the page dependency lands.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Muse fixture**. Synchronize process lifetime in `muse-process.spec.ts`.
- [x] **Lot R — Workstation**
  - [x] Batch read-only elections with one journal, registry and presence snapshot.
  - [x] Retain the proven holder after grant expiry for catalogue display.
  - [x] Read seats off the catalogue thread.
  - [x] Map the seat snapshot to shared terminal rows.
  - [x] Verify seat transfer, terminal renewal, expiry and unread state in `conductor-view.spec.ts`.
  - [x] Verify consent, reader failure, grouping and wire projection in `portfolio-names.spec.ts`, `portfolio-facts.spec.ts`, `portfolio-placement.spec.ts`, `catalogue-placement.spec.ts` and `placement-wire.spec.ts`.
  - [x] Record new sources in the trunk ownership coverage.
- [ ] **Lot R2 — Review corrections**
  - [ ] Qualify the installed worker and its 60-repository read in `seats-consumer.spec.ts`.
  - [x] Bound proof retention and refresh placement on journal changes in `portfolio-facts.spec.ts`.
  - [ ] Check holder continuity, release and isolated Git reads in `conductor-view.spec.ts`.
  - [x] Check capture proof and seat-derived roles independently in `kernel-gate.spec.ts`.
- [ ] **Version and final validation**
  - [x] Align published package metadata, pins and packaging fixture locks.
  - [x] Run targeted workstation checks.
  - [ ] Check Actions for the draft pull request.
