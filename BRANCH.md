# Feature: Pages MCP for CLI sessions

## Objective

- [ ] Connect CLI agents to Pages through cluster-mesh and publish private local site bundles.

## Scope / Guardrails

- [x] Use the isolated `tmp/pages-mcp` worktree on `feat/pages-mcp-connect`.
- [x] Use repository Make targets with `ENV` last and a dedicated test environment.
- [x] Use local synthetic fixtures only for tests. Leave production, credentials, commits, and publication to the owner.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `packages/remote/package.json`
  - `package-lock.json`
  - `api/package-lock.json`
  - `spec/SPEC_EVOL_CLUSTER_MESH_MCP_REGISTRY_ARTIFACTS.md`
  - `.h2a/REPORT-PAGES-MCP.md`
  - `.h2a/REPORT-PAGES-CI.md`
  - `.h2a/REPORT-PAGES-CI2.md`
  - `.h2a/REPORT-PAGES-MERGE.md`
  - `.h2a/REPORT-TRANSIENT-METADATA.md`
  - `.h2a/REVIEW-PAGES-MCP.md`
  - `.github/workflows/ci.yml`
  - `scripts/ci/tool-locks.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] BR-PAGES-CI-EX1 allows `.github/workflows/ci.yml` for the two isolated Cluster Mesh workstation source checks.

## Feedback Loop

- [x] BR-PAGES-CI-EX1 adds the locked MCP SDK to the Node 22 and 24.15 source checks so they can test the Pages stdio bridge. Revert both SDK additions and the matching tool profile if the isolated source checks move to another runner.
- [x] Live login and UAT deferred to the owner by request.
- [x] Retain the Pages branch plan after merging the Apache-2.0 train. The incoming release plan is available in `MERGE_HEAD:BRANCH.md` at `42f0c8bf54544066879c1cc2967e437e5ec88823`.
- [x] Typecheck, both focused specs, and the retained memory P1 receipt verifier passed after the merge resolution on the default Docker network.
- [ ] Staging blocked by the read-only worktree index directory.

## AI Flaky tests

- [x] No model-provider tests in scope.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** with one worktree and one isolated validation environment.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Read repository rules and verify the worktree mechanically.
  - [x] Trace the Pages OAuth, tool and signed upload contracts.
  - [x] Identify `typecheck-cluster-mesh` and `test-cluster-mesh` for `ENV=test-pages-mcp-connect`. Fake servers bind ephemeral loopback ports.

- [x] **Lot 1 — Pages CLI**
  - [x] Reuse loopback PKCE, token storage and refresh locking for Pages.
  - [x] Forward MCP tools over stdio and stream private local bundles.
  - [x] Add fake-server coverage for OAuth, stdio and upload behavior in `packages/cluster-mesh/tests/workstation/pages-mcp.spec.ts`.
  - [x] Align `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` with the package version.

- [x] **Lot 2 — Docs consolidation**
  - [x] Align cluster-mesh 0.55.3 metadata, locks and the MCP artifact spec.
  - [x] Record client registration commands and the read-only immo comparison.

- [ ] **Lot 3 — Final validation**
  - [x] Run typecheck and focused specs via Make.
  - [x] Verify branch scope relative to the incoming merge parent.
  - [ ] Stage the merge resolutions from a writable Git worktree index.

- [ ] **Lot 4 — Claude metadata rewrite recovery in cluster-mesh 0.55.3**
  - [x] Preserve transient samples in `packages/cluster-mesh/src/workstation/conversation/claude-session.ts` and `packages/cluster-mesh/src/workstation/conversation/transcript-file.ts`.
  - [x] Bound watch deferral in `packages/cluster-mesh/src/workstation/conversation/stream.ts` and refuse transient summary samples in `packages/cluster-mesh/src/workstation/conversation/summary.ts`.
  - [x] Handle the proof result in `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/conversation-consent.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/resume-shares.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/service.ts`, and `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts`.
  - [x] Add race coverage in `packages/cluster-mesh/tests/workstation/conversation/catalogue-recovery.spec.ts` and record the fix in `packages/cluster-mesh/CHANGELOG.md`, `BRANCH.md`, and `.h2a/REPORT-TRANSIENT-METADATA.md`.
  - [ ] Run the cluster-mesh workstation tests in CI.
