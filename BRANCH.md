# Feature: Repair the artifacts browser upload page

## Objective

- [x] Make the self-contained upload page execute under its own CSP.

## Scope / Guardrails

- [x] Worktree `tmp/artifacts-upload-csp` uses `ENV=test-artifacts-upload-csp`.
- [x] Run test and release checks through Make, with ENV last.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/artifacts/**`
  - `package-lock.json`
  - `BRANCH.md`
  - `api/src/services/mcp/cluster-registry.ts`
  - `api/tests/api/app-mcp-installed.test.ts`
  - `api/tests/api/app-mcp-registry.test.ts`
  - `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.github/**`
  - `.track/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - None for this branch.
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop

- [x] `clarification` Review pr1122-astra: align `ARTIFACTS_PROVIDER_VERSION` in `packages/artifacts/src/mcp-core.ts` with 0.2.29 (installed-consumer probe compares both).
- [x] BR-EX1: Repin the APP-P1 digest as required for each artifacts release (precedent: `4a333a656c`). Impact: four API files, digest values and one comment only. Rollback: revert the repin commit.
- [x] BR-EX2: The cluster-mesh selected fixture pins the artifacts release tuple. Impact: fixture manifest version strings and its generated lock. Rollback: revert the fixture commit.
- [x] BR-EX3: Match the tuple assertion to the verified artifacts 0.2.29 archive. Impact: one expected integrity string in the packaging test. Rollback: revert the assertion commit.

## AI Flaky tests

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for the package fix and regression checks.

## UAT Management (in orchestration context)

- UAT checkpoints are listed inside Lot 1 and Lot 2.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the isolated worktree and inspect the immo renderer call.
- [x] **Lot 1 — Upload page and CSP**
  - [x] Reproduce both defects in `packages/artifacts/tests/upload-page-render.test.ts`.
  - [x] Repair the syntax and match the inline scripts and style to the CSP.
  - [x] Verify the published version, bump the workspace versions and document host compatibility.
  - [x] UAT: verify exchange, PUT, commit and list in Chromium with mocked endpoints.
  - [x] Align the MCP provider version constant with 0.2.29.
  - [x] Repin the APP-P1 manifest digest for 0.2.29.
  - [x] Align the cluster-mesh selected packaging fixture with artifacts 0.2.29.
  - [x] Update the cluster-mesh tuple assertion to the verified artifacts 0.2.29 integrity.
- [ ] **Lot 2 — Final validation**
  - [ ] Run scope, artifacts tests, typecheck, lint and pack (CI `validate-artifacts` green).
  - [x] Push the branch and open the PR.
  - [ ] UAT: upload page served by a real host (Pages preprod) with the HTTP CSP header.
  - [ ] Remove BRANCH.md at merge-prep after CI and UAT.
