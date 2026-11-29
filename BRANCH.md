# Feature: Give mcp-broker an owning validation in consumer-contracts

## Objective
Map `mcp-broker` to its existing owning validation job (`memory-l5-qualification`, which executes `typecheck-mcp-broker`, `build-mcp-broker`, `memory-l5-lint`, and `test-mcp-broker SCOPE=tests` on `packages/mcp-broker/**` changes) in `scripts/ci/consumer-boundaries.json` and cover it in `scripts/ci/consumer-contracts.test.mjs`.

## Scope / Guardrails
- Scope limited to `scripts/ci/consumer-boundaries.json`, `scripts/ci/consumer-contracts.test.mjs`, and `BRANCH.md`.
- Make-only workflow, no direct Docker commands.
- Root workspace `/home/antoinefa/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in isolated worktree `tmp/ci-mcp-broker`.
- Automated test campaigns run on dedicated environments (`ENV=test-ci-broker`, `ENV=test-mcp-broker`), never on root `dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/consumer-boundaries.json`
  - `scripts/ci/consumer-contracts.test.mjs`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (not touched)
  - `.github/workflows/**` (not touched — existing `memory-l5-qualification` job already runs `typecheck-mcp-broker` and `test-mcp-broker`)
- **Exception process**:
  - None required.

## Feedback Loop
- None.

## AI Flaky tests
- None expected.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch**
- Rationale: Single isolated CI metadata and test fix in one worktree.

## UAT Management (in orchestration context)
- No UI/runtime changes; CI verification only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `scripts/ci/consumer-contracts.mjs`, `scripts/ci/consumer-boundaries.json`, `.github/workflows/ci.yml`, and `Makefile`.
  - [x] Create isolated worktree `tmp/ci-mcp-broker` on `ci/mcp-broker-owning-validation` from `origin/main`.
  - [x] Verify `memory-l5-qualification` path-filters on `packages/mcp-broker/**`, is in `ci-gate.needs`, and runs `make memory-l5-gate LOT=1` (`typecheck-mcp-broker` + `test-mcp-broker SCOPE=tests`).
  - [x] Confirm scope boundaries (`Allowed/Forbidden/Conditional`) with zero workflow edits needed.

- [x] **Lot 1 — Map mcp-broker owning validation and update tests**
  - [x] Set `mcp-broker` `"validation": "memory-l5-qualification"` and add `owningValidations["mcp-broker"]` in `scripts/ci/consumer-boundaries.json`.
  - [x] Update and expand `scripts/ci/consumer-contracts.test.mjs` to cover `mcp-broker` owning validation and retain an actually unvalidated package for the fail-closed test.
  - [x] Lot gate:
    - [x] `make test-ci-consumer-contracts ENV=test-ci-broker`
    - [x] `make test-ci-compatibility ENV=test-ci-broker`
    - [x] `make test-ci-installed-tuple ENV=test-ci-broker`
    - [x] `make test-ci-expected-results ENV=test-ci-broker`
    - [x] `make test-publishable-manifests SCOPE=scripts/ci/publishable-ci-wiring.test.mjs ENV=test-ci-broker`
    - [x] `make test-mcp-broker ENV=test-mcp-broker`
    - [x] `make typecheck-mcp-broker ENV=test-mcp-broker`

- [ ] **Lot N — Final validation**
  - [x] Verify `make scope-check` is clean.
  - [ ] Final gate step 1: push branch and open PR `ci: give mcp-broker an owning validation` using `BRANCH.md` + option justification as PR body.
  - [ ] Final gate step 2: watch `gh pr checks <n> --watch` until green.
  - [ ] Final gate step 3: commit deletion of `BRANCH.md` and push (merge-prep commit; no merge, no publish).
