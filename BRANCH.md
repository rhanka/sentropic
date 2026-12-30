# Fix: Daily provider checks

## Objective
- [x] Let the daily and hourly model checks reach the providers again.

## Scope / Guardrails
- [x] Work in `tmp/pages-split` on `fix/daily-provider-checks` from `main`.
- [x] Change no product source, model, budget or timeout.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `e2e/Dockerfile`
  - [x] `.github/workflows/ci-ai-daily.yml`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `api/**`, `packages/**`, `apps/**`

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Repair both checks**
  - [x] Pin the musl and SQLite packages currently served by Alpine v3.24.
  - [x] Use the pulled toolbox directly: saving and loading it in the same job recorded the wrong producer.
  - [ ] Pull request checks pass.
  - [ ] One manual run of the daily check on this branch reaches the models.
  - [ ] Next scheduled live qualification builds the browser image.
