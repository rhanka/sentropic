# Feature: Claude model choice and full phone answers

## Objective
- [x] Let Remote change the model and effort of an open Claude session, and answer every question of one request.

## Scope / Guardrails
- [x] Never send a key to a card, a draft or a saved default.
- [ ] Publish only after the owner approves.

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
- [x] No model call. Terminal races use recorded frames and deterministic barriers.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — One build lane, reviews from another model family.

## UAT Management (in orchestration context)
- [ ] After installation, change the model and the effort of one reopened Claude session from Remote.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Model and effort**
  - [x] Read and change them through guarded writes, proven on a real isolated Claude.
- [x] **Lot 2 — Phone answers**
  - [x] Send every answer of one request within the live link budget.
- [x] **Lot 3 — Faster comment listing**
  - [x] Join fix/comments-list-read, reviewed by another model family.
- [ ] **Lot 4 — Release**
  - [x] Align the release at 0.55.8.
  - [ ] Pass the GitHub checks.
