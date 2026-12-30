# Feature: split the Pages database suite

## Objective
- [x] Run the reader frame tests of Pages in their own job, so that the suite stays far from its 20 minute limit.

## Scope / Guardrails
- **Allowed Paths (implementation scope)**:
  - `.github/workflows/ci.yml`
  - `scripts/ci/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - None

## Plan / Todo (lot-based)
- [x] **Lot 1 — Split**
  - [x] Add the `pages-postgres-frame` suite and take its file out of `pages-postgres`.
  - [x] Keep every test: the second suite lists all other files with a wildcard.
  - [x] Leave the time limit unchanged.
- [ ] **Lot 2 — Proof**
  - [ ] Both jobs are green on GitHub and each stays under 15 minutes.
