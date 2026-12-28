# Feature: Read-only conductor view

## Objective

- [x] Provide the h2a panel with the elected live conductor and its terminal when proven.

## Scope / Guardrails

- [x] Work in `tmp/conductor-perf` on `feat/conductor-view-single-read` at base `304c573897`.
- [x] Use synthetic stores and procfs fixtures.
- [x] Run the requested Make checks serially on `ENV=test-conductor-perf` with more than 42000 MB free on `/home` before each run.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`, `.h2a/REPORT-CONDUCTOR-VIEW.md`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/conductor.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/index.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/operator-seat-grant.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/identity/muse-addresses.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/identity/muse-provider-launch.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/identity/keeper-terminal.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/handover/mutation.js`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/local-files/presence.ts`
  - [x] `packages/cluster-mesh/tests/workstation/central-disk-waits.spec.ts`, `packages/cluster-mesh/tests/workstation/fixtures/central-disk-waits.mjs`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/local-files/store.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/stdio.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/focus.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/focus-jobs.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/inject-ports.ts`, `packages/cluster-mesh/src/workstation/local/h2a/index.ts`
  - [x] `packages/cluster-mesh/tests/workstation/local-h2a-focus-worker-preload.spec.ts`, `packages/cluster-mesh/tests/workstation/local-h2a-inject-ports.spec.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/sessions.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/handlers.ts`
  - [x] `packages/cluster-mesh/tests/workstation/conductor-view.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/local-h2a-stdio-birth.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/local-h2a-grant-reattach.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - [x] `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - [x] `packages/cluster-mesh/package.json`, `packages/cluster-mesh/CHANGELOG.md`
  - [x] `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json`
  - [x] `packages/cluster-mesh/src/memory/host-entry.ts`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - [x] `packages/remote/package.json`, `package-lock.json`, `api/package-lock.json`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/lease-deadline.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-input.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/up-native-effects.ts`
  - [x] `packages/cluster-mesh/tests/workstation/link-expiry.spec.ts`, `packages/cluster-mesh/tests/workstation/fixtures/control-link.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql`, `.github/workflows/**`
- [x] **Exception process**
  - [x] Record reason, impact and rollback in the feedback loop before expanding scope.

## Feedback Loop

- [x] Use the release paths from the previous cluster-mesh version bumps.

## AI Flaky tests

- [x] Use deterministic fixtures and existing timeouts.

## Orchestration Mode (AI-selected)

- [x] One integrated branch and a serial check cycle.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch and confirm that its worktree is clean.
- [x] **Lot 1 — Conductor view**
  - [x] Share election logic and bound Git binding resolution.
  - [x] Prove terminal ownership through the elected row's ancestry and the keeper's socket owner sidecar.
  - [x] Check exact birth ticks for stamped rows and same-boot opening time with a one-second allowance for unstamped rows.
  - [x] Cover routing, refused terminal evidence, dormant claims and read-only operation in `conductor-view.spec.ts`.
- [x] **Lot 2 — Release metadata and validation**
  - [x] Align the release at 0.55.6 and verify that sibling fixture lock entries are unchanged.
  - [x] Run `make test-cluster-mesh SCOPE=tests/workstation/conductor-view.spec.ts`.
  - [x] Run `make typecheck-cluster-mesh` on the final sources.
  - [x] Record the API, evidence, checks and open limits in the report.
- [x] **Lot 3 — Stdio birth stamps**
  - [x] Sample and recheck the published process's birth ticks during stdio session publication.
  - [x] Keep caller process declarations out of presence and leave role proof unchanged.
  - [x] Run `make test-cluster-mesh` for `local-h2a-stdio-birth.spec.ts`, `conductor-view.spec.ts`, and `local-h2a-session-open-pid.spec.ts`.
  - [x] Run the final `make typecheck-cluster-mesh`.
- [x] **Lot 4 — Conductor review follow-up**
  - [x] Restrict birth observation to direct stdio and restore the central shim birth hint.
  - [x] Preserve seals across refreshes or return a retryable error and keep the row.
  - [x] Refresh locally held rows before opening a replacement ID and retain strict foreign-owner checks.
  - [x] Read one quiet registry snapshot per view and omit candidate enrichment.
  - [x] Record the synthetic timings and the Git child-process boundary.
  - [x] Validate the signed central reconnect, both direct stdio transitions, and the existing election fixtures.
  - [x] Record the workstation retries and the lock-contention platform gate.
- [ ] **Lot 5 — Lease clock after eight hours**
  - [x] Refresh the lease clock at each authority renewal and keep the suspend check.
  - [ ] Run the merged workstation specs and `make typecheck-cluster-mesh`.
  - [ ] Verify the branch CI and obtain the owner approval for the publication.
