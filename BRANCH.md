# Feature: Follow the workstation conductor seat

## Objective
- [ ] Project the read-only conductor seat onto the shared terminal catalogue.

## Scope / Guardrails
- [x] Work in `tmp/claude-questions` from `origin/main`.
- [x] Use temporary fixtures, focused host tests and a draft pull request.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/remote/package.json`
  - [x] `package-lock.json`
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
- [ ] **Lot 0 — Muse fixture**. Synchronize process lifetime in `muse-process.spec.ts`.
- [ ] **Lot R — Workstation**. Batch and project seats, exercise the reader, catalogue and wire, and align package metadata.
