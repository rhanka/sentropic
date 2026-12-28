# Feature: Comments on any published page

## Objective
- [x] Let readers comment on every published page, whatever tool produced it.

## Scope / Guardrails
- [x] Keep the page encoding, the page policy and the author scripts unchanged.
- [x] Never publish an npm package or change a deployment file in this branch.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/pages/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] No exception requested.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — The reader tool branch is merged here once final.

## UAT Management (in orchestration context)
- [ ] Comment on a page made outside the design system, on phone and desktop, in preproduction.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Server**
  - [x] Place both reader scripts first in every page.
  - [x] Serve them compressed and without waiting for the database.
  - [x] Pass an independent review.
- [ ] **Lot 2 — Reader tool**
  - [ ] Merge the final reader tool branch.
  - [ ] Prove selection and comments on varied and very long pages with the real server.
  - [ ] Pass an independent review of the joined branch.
