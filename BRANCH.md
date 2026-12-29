# Feature: Artifacts 0.2.38, private files behind nginx

## Objective
- [ ] Give `@sentropic/artifacts` what a server needs to let nginx serve private files: a signed address for sixty seconds, a checked answer, and the nginx configuration with its bench.

## Scope / Guardrails
- [x] Scope limited to `packages/artifacts`, the digest that the API pins, and the CI lane of the bench.
- [x] No migration. The running server does not change.
- [x] The Pages part comes in a later branch, once this version is on npm.
- [x] Make-only workflow, no direct Docker commands, `ENV=test-artifacts-files` as the last argument.
- [x] Development in the isolated worktree `tmp/artifacts-files` on branch `feat/artifacts-private-files`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/**`
  - [x] `api/src/services/mcp/cluster-registry.ts`
  - [x] `api/tests/api/*mcp*.test.ts`
  - [x] `package-lock.json`, `api/package-lock.json` (own version string)
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/**`, `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts` (version of the candidate)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths**: `.github/workflows/ci.yml` and `scripts/ci/**`, for the `private-files` lane only.

## Feedback Loop
- [x] A clock check of the activation vectors gave a ticket of 50 ms, too short on a slow machine: it now lasts 250 ms, and the suite stays under its limit of five seconds.

- [x] A review by another model gave eight findings: the signed version, pages with a range, `useHandle`, the port of the store, the cache rule, the size of the headers and the names of the store are corrected; the limits stay as designed.

## Plan / Todo (lot-based)
- [x] **Lot 1**: signer, answer, `describe`, nginx configuration, vectors, bench.
- [ ] **Lot 2**: CI green, review, publication on npm.
