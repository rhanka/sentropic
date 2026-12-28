# Fix: a command line tool returns from the consent page

## Objective
- [ ] After "Allow", the browser returns to the local address of a command line tool.

## Scope / Guardrails
- [x] Change only the form rule of the sign-in service. Registered return addresses stay checked by the server.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `apps/auth-idp/**`
  - [x] `api/tests/**`
  - [x] `e2e/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] None.

## Feedback Loop
- [x] Preproduction trial, 28 December: consent recorded, browser never returned to `http://localhost:33418/callback`.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [ ] First sign-in of a command line tool on preproduction, from an account without a consent.

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Return address**
  - [x] Allow `http://localhost:*` and `http://127.0.0.1:*` in production mode too.
  - [x] Test a first consent in a real browser under the production rule.
  - [ ] Merge with every GitHub check green.
