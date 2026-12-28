# Fix: Separate live text lease

## Objective
- [x] Keep a Claude permission request and its private details across a reader renewal.

## Scope / Guardrails
- [x] Keep the five interleavings of the first review and the two of the second review closed.
- [ ] Publish only after the owner approves, after version 0.55.6.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/remote/package.json`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/ci.yml`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] No exception requested.

## AI Flaky tests
- [x] No model call. Races use deterministic barriers.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — One build lane, one review from another model family.

## UAT Management (in orchestration context)
- [ ] After installation, check a permission card with its details in Remote on a newly started Claude session.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Lease**
  - [x] Cover each reviewed interleaving in `tests/workstation/conversation/live-files.spec.ts`.
  - [x] Separate consent from renewal in `src/workstation/conversation/live-files.ts`.
- [ ] **Lot 2 — Release**
  - [x] Align the release at 0.55.7.
  - [ ] Pass the third review and the GitHub checks.
