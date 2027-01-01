# Feature: First installation of stp and accounts reading

## Objective
- [ ] `stp` names every package it lacks in one message, and `cluster-mesh accounts refresh` shows its progress and keeps a good Codex reading.

## Scope / Guardrails
- [x] Work only in `tmp/stp-cli` on branch `fix/stp-first-install`.
- [x] No container, dependency installation or push from this workstation.
- [x] No version number and no lock changes; the conductor sets them.
- [x] All new text in English, apart from the French words of the accounts listing.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `package-lock.json`, `api/package-lock.json`, `ui/package-lock.json`, `packages/remote/package.json` (conductor only, version number)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [ ] `attention`: the real Codex journals were not opened, so the cause seen in the trial is reproduced from invented lines only.

## AI Flaky tests
- [x] None in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** (four small corrections of one package).

## UAT Management (in orchestration context)
- [ ] Repeat the trial from npm in an empty folder after the publication.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Lanes**
  - [x] Remove `MemoryHigh` from the lane scope, keep `MemoryMax=8G`.
- [x] **Lot 2 — Codex reading**
  - [x] Reproduce a second read that fails after a good one, then correct it.
- [x] **Lot 3 — Progress of `accounts refresh`**
  - [x] Print each tool as soon as it is read, with the tools still being read.
- [x] **Lot 4 — Packages of stp**
  - [x] Keep them optional peers; check them all once at start.
- [ ] **Lot 5 — Final validation**
  - [ ] Type checks, unit suites and packaging suites green on GitHub.
  - [x] Version, pins and locks set by the conductor.
