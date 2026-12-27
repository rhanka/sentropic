# Feature: Adopt Apache-2.0 (chore/apache-2.0)

## Objective

- [ ] Relicense first-party Sentropic material, including skills, and qualify the Apache-2.0 npm release train.

## Scope / Guardrails

- [x] Use the isolated worktree at `tmp/apache` and Make targets with `ENV` last.
- [x] Keep PR 1380 in preparation. Publication requires a separate owner decision.
- [x] Keep checks in dedicated test environments and new text in English.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**
  - `BRANCH.md`, `LICENSE`, `NOTICE`, `README.md`, `package.json`, `package-lock.json`, `**/package.json`, `**/package-lock.json`
  - `packages/*/LICENSE`, `packages/*/NOTICE`, `packages/*/README.md`, `packages/*/CHANGELOG.md`
  - `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/accounts/**`, `packages/cluster-mesh/tests/accounts-*.spec.ts`, `packages/cluster-mesh/tests/fixtures/accounts/**`, `packages/cluster-mesh/tests/packaging/accounts-consumer.spec.ts`
  - `packages/artifacts/src/mcp-core.ts`, `packages/contracts/src/cluster-mesh-namespace.ts`, `packages/mcp-platform/src/tool-configuration.ts`, `api/src/services/mcp/cluster-registry.ts`
  - Release version assertions and packaging fixtures under `packages/*/tests/**` and `api/tests/**`
  - `packages/remote/Dockerfile`, `scripts/ci/consumer-boundaries.json`, `scripts/ci/consumer-contracts.test.mjs`, `scripts/ci/consumer-locks.json`, `scripts/ci/ci-lockfile-installs.test.mjs`
  - `packages/remote/equivalence.json`
  - `packages/cluster-mesh/tests/packaging/stateful-consumer.sh`, `packages/cluster-mesh/tests/storage/installed-siblings.mjs`
- **Forbidden Paths (must not change in this branch)**
  - Root `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
  - `**/vendor/**`, `**/THIRD-PARTY-NOTICES.md`, upstream code and assets
- **Conditional Paths (allowed only with explicit exception)**
  - `api/drizzle/*.sql` (max 1 file), `.github/workflows/**`
  - `docs/governance/SHA256SUMS`, `.h2a/REPORT-APACHE.md`, `.h2a/APACHE-THIRD-PARTY.md`, `.h2a/REPORT-TRAIN.md`, `.h2a/REPORT-TRAIN-CI.md`, `.h2a/REPORT-TRAIN-MERGE.md`
  - `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json`, `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json.sha256`, `tools/memory-mcp-l5/artifacts/archives/**`, `tools/memory-mcp-l5/artifacts/history/**`, `tools/memory-mcp-l5/artifacts/lock-snapshots/**`
  - `packages/remote/Makefile`, `apps/joint/Makefile`
- **Exception process**
  - [x] Record the exception ID, reason, impact, and rollback in the Feedback Loop.

## Feedback Loop

- [x] `BR01-EX1` Refresh the governance manifest checksums. Roll back with the kit manifests.
- [x] `BR01-EX2` Record license inventory, CI findings, and the release train under `.h2a/`. Roll back by removing the reports.
- [x] `BR01-EX3` Accept the owner's follow-up request to prepare patch versions and qualify packages.
- [x] `BR01-EX4` Align the Chat pair workflow archive and Remote Make pin with Chat UI. Use the Joint Dockerfile pin for both Joint gates. Roll back the Make and workflow edits with their package pins.
- [x] `BR01-EX5` Refresh the P1 receipt and record the PR 1380 CI investigation. The receipt covers the release train's P1 closure. Roll back the generated receipt, history entry, and lock snapshot with the train inputs, and remove the CI report.
- [x] `BR01-EX6` Apply Apache-2.0 headers to the Accounts files from PR 1376 and align Cluster Mesh at 0.55.1. Roll back the headers and pins together with the merge resolution and remove the merge report.
- [ ] P1 receipt generation requires the corrected root lock at `HEAD` for recoverable provenance. This worktree review ends before the commit.
- [x] Preserve the incoming development plans in the main parents `69f27f2940dbb7710400847eb20b9aa5976e21ca:BRANCH.md` and `d4d57fe37fde6675faebcb2e5fc65f08c1ab393b:BRANCH.md`. This worktree uses one active plan for PR 1380.
- [x] Preserve the PR 1376 development plan at `7ea786bf9ee3dd17581c1aa797247b4e2b8d80dd:BRANCH.md`.

## AI Flaky tests

- [x] No AI test results accepted as flaky.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** for one integrated license and release qualification cycle.

## UAT Management (in orchestration context)

- [x] Track product validation through the Remote and Joint qualification gates.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify the branch with Harness and read the CI package publication contract.
  - [x] Compare all 24 package versions with the public npm registry.
- [x] **Lot 1 — License and merge**
  - [x] Adopt Apache-2.0, ship notices, take main's lockfile resolutions, and update first-party metadata including Site Header.
- [x] **Lot 2 — Version train**
  - [x] Prepare the patch versions, first-release versions, local locks, changelogs, and release assertions.
  - [x] Retain the base private connector manifests and consumer validation ownership.
  - [x] Pack candidates and refresh the Cluster Mesh selected lock, frozen Contracts receipt, and Remote Chat UI digest.
- [ ] **Lot 3 — Final validation**
  - [x] Check the Joint image pin.
  - [x] Validate Local Scheduler, MCP Platform, the scoped Remote relocation suite, and the Cluster Mesh stateful packed consumer in dedicated test lanes.
  - [ ] Regenerate and verify the P1 pre-candidate manifest from the committed broker range and root lock.
  - [x] Recheck CI for PR 1380 and record findings in `.h2a/REPORT-TRAIN-CI.md`.
  - [ ] Complete the packed-consumer and workflow checks in a container environment with registry DNS and working Buildx.
  - [ ] Record owner authorization before starting the publish train.
