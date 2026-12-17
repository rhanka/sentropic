# Feature: Git Live packaging qualification

## Objective
- [x] Qualify the unpublished contracts sibling with the cluster-mesh candidate on #1224.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/tests/packaging/**`
  - `packages/cluster-mesh/tests/storage/installed-siblings.mjs`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Test Plan
- [x] Verify the candidate receipt, selected lock and installed contracts integrity.
- [ ] Run lazy and stateful consumer qualification for the candidate.
- [ ] Check installed storage consumers with the verified contracts archive.
