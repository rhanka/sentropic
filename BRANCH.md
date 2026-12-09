# Feature: Deterministic supervisor relay test frame window

## Objective
Fix the flaky CI failure `expected 403 to be 200` in `apps/artifact-content/tests/data-plane-relay.test.ts` (`test-api-unit-integration (app-cluster-mesh, 1)`) caused by a millisecond clock straddle in the test's frame construction.

## Scope / Guardrails
- Scope limited to the failing test's frame construction; no production behavior change.
- Make-only workflow, no direct Docker commands.
- Branch development in isolated worktree `tmp/fix-relay-403`.
- Automated test campaigns on dedicated environment `ENV=test-relay`, never on root `dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `apps/artifact-content/tests/data-plane-relay.test.ts`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- none

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single-file test determinism fix, no sub-workstreams.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- UAT checkpoints must be listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/fix-relay-403`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`ENV=dev`) if UI changes exist.
  - Switch back to `tmp/fix-relay-403` after UAT.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/testing.md`.
  - [x] Confirm isolated worktree `tmp/fix-relay-403` and branch `fix/data-plane-relay-403`.
  - [x] Capture Makefile targets for debug/testing (`test-api-endpoints SCOPE=...`, `test-app-cluster-mesh`, `exec-api`).
  - [x] Define environment mapping: `ENV=test-relay`, API 9491, UI 5691, Maildev 1591.
  - [x] Confirm command style: `make ... <vars> ENV=<env>` with `ENV` last.
  - [x] Confirm scope and guardrails; `harness check branch` PASS C1.

- [x] **Lot 1 — Deterministic frame window in the relay test**
  - [x] Root-cause the CI failure with evidence (CI log, straddle measurement, deterministic straddle repro).
  - [x] Capture the clock once when sealing the test frame (same pattern as `supervisor-relay-fixture.ts`).
  - [x] Sweep `apps/artifact-content`, `apps/sandbox-node` and `packages` for the same time-bomb class.
  - [x] Lot gate:
    - [x] `make test-api-endpoints SCOPE=apps/artifact-content/tests/data-plane-relay.test.ts API_TEST_ARGS="--config ../apps/artifact-content/vitest.config.ts" API_TEST_WORKERS=1 ENV=test-relay`
    - [x] `make test-app-cluster-mesh APP_CLUSTER_MESH_ARGS="--no-file-parallelism --shard=1/2" ENV=test-relay`
    - [x] tsc + eslint for artifact-content (part of `test-artifact-content` target)

- [x] **Lot 2 — Final validation**
  - [x] Record root cause, fix and sweep results in the orchestrator report.
  - [ ] Final gate: PR + CI green on `fix/data-plane-relay-403`.
