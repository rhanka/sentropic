# Feature: Canonical plain comment bodies (O3)

## Objective
- [ ] Publish the canonical plain-v1 codec and authenticated human attribution constants and qualify the cluster-mesh peer.

## Scope / Guardrails
- [x] Work in `tmp/comments-plain-v1` with Make targets and `ENV=test-comments-plain-v1` last for the main integration.
- [ ] Push the feature branch and open a PR. Release through CI after merge-prep removes this file.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/comments/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.github/**`
  - `.track/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/src/modules/catalog.ts` (BR03-EX1)
  - `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts` (BR03-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (BR03-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BR03-EX1)
  - `api/package-lock.json` (BR03-EX2)
  - `ui/package-lock.json` (BR03-EX2)
- **Exception process**:
  - [x] BR03-EX1 — The conductor approved aligning runtime peer discovery, the four O3 live-byte pins, and the selected packaging tuple with comments 0.4.0. The fixture manifest has no generator. Following `ff48068851`, edit only its two dependency version strings by hand, then generate the lock exclusively with `make refresh-lazy-package-lock`. Rollback by reverting the corresponding Round 2 commits to restore the previous range, pins and fixture pair.
  - [x] BR03-EX2 — Regenerate the API and UI lockfile entries for the local cluster-mesh workspace package after the 0.28.4 bump. Revert these generated entries with the package version and peer range if rolling back the integration.

## Feedback Loop
- [x] Verify the four O3 live-byte pins and all other frozen M1 checks in the PostgreSQL comments suite.
- [x] Rerun the broad and focused PostgreSQL checks on the isolated in-memory database volume.

## AI Flaky tests
- [x] No AI tests in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** for the public API and its peer compatibility.

## UAT Management (in orchestration context)
- [ ] Verify the packed exports and both installed peer minors in a disposable test environment.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch and isolate package tests under `ENV=test-comments-o3`.
- [x] **Lot 1 — Package exports**
  - [x] Witness RED in `tests/plain.spec.ts` and verify the digest, values, and runtime freezing.
  - [x] Check the registry and bump comments, then update the changelog and workspace lock.
- [x] **Lot 2 — Test builder adoption**
  - [x] Update `tests/conformance/comments-conformance.ts` and `tests/annotation-revisions.spec.ts`.
  - [x] Run the comments suite with `tests/revision-hash.spec.ts` and verify the installed pack.
- [ ] **Lot 3 — Peer compatibility**
  - [x] Check the registry, widen the peer range, and bump cluster-mesh with its changelog and workspace lock.
  - [x] Refresh the workspace and app lockfile pins for cluster-mesh 0.28.4 after integrating main.
  - [x] Align runtime comments discovery with the optional peer range.
  - [x] Align the selected packaging tuple and regenerate its lock with the verified comments sibling archive.
  - [ ] Qualify both comments minors against the installed comments storage path.
- [ ] **Lot 4 — Final validation**
  - [x] Run scoped type checks and mesh lint.
  - [x] Run scope check on the peer compatibility commit..
  - [ ] Push and open the PR with gate results and CI release tags.
