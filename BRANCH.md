# Feature: Own domains in cluster-mesh 0.56.0

## Objective
- [ ] Let the owner of a page serve it under a name that they own: a register of names, the proof in the DNS, and the route with its certificate, for any module of the instance.

## Scope / Guardrails
- [x] Scope limited to `packages/cluster-mesh`, the check of a module's own names in `apps/instance`, and the CI scope of the new tests.
- [x] One new table, created by the host in a release step. No table is created at start.
- [x] Nothing is served yet: Pages uses this version in a later branch.
- [x] Make-only workflow, no direct Docker commands, `ENV=test-domains` as the last argument.
- [x] Development in the isolated worktree `tmp/cm-domains` on branch `feat/cluster-mesh-domains`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
  - [x] `apps/instance/**`
  - [x] `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (own version string)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths**: `Makefile`, two lines (BR-DOM-EX1, BR-SEC-EX1).

## Feedback Loop
- [x] BR-DOM-EX1: the PostgreSQL lane of the CI also runs `tests/domains-`. Impact: one more scope in an existing lane. Rollback: remove the line.
- [ ] BR-SEC-EX1: the PostgreSQL lane of the CI also runs `tests/security-`. Reason: the limits and strikes must be proved on real PostgreSQL. Impact: one more scope in an existing lane. Rollback: remove the line.

## Plan / Todo (lot-based)
- [x] **Lot 1**: register, states, limits, DNS checks, certificate reading, route writer, tests on both stores.
- [ ] **Lot 2**: CI green, review, publication on npm.
