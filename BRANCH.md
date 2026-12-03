# Feature: Canonical plain comment bodies (O3)

## Objective
- [ ] Publish the canonical plain-v1 codec and authenticated human attribution constants and qualify the cluster-mesh peer.

## Scope / Guardrails
- [x] Work in `tmp/comments-plain-v1` with Make targets and `ENV=test-comments-o3` last.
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
  - None.
- **Exception process**:
  - [ ] Declare any exception with rationale, impact and rollback before editing.

## Feedback Loop
- [ ] Resolve the frozen M1 byte checks before merge. O3 updates four pinned comments files, and the required contract test change sits outside the builder scope.
- [ ] Resolve PostgreSQL test timeouts seen in both the broad and focused source lanes.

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
  - [ ] Qualify both comments minors against the installed comments storage path.
- [ ] **Lot 4 — Final validation**
  - [x] Run scoped type checks and mesh lint.
  - [x] Run scope check on the peer compatibility commit..
  - [ ] Push and open the PR with gate results and CI release tags.
