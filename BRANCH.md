# Feature: Games parental accounts (`feat/games-parental`)

## Objective

- [x] Integrate the accounts package from the accounts branch and implement Lot A of the games parental design and screen contract.

## Scope / Guardrails

- [x] Use the isolated `tmp/parental` worktree and test environment `test-games-parental`.
- [x] Keep tests to named specs, one worker, a five-minute timeout and no containers.
- [x] Leave the origin/main merge open for review.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths**:
  - `BRANCH.md`
  - `.h2a/REPORT-PARENTAL-A.md`
  - `packages/cluster-mesh/src/accounts/**`
  - `packages/cluster-mesh/tests/accounts-*.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/accounts/**`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/CHANGELOG.md`
- **Forbidden Paths**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths**:
  - `packages/cluster-mesh/package.json`, `package-lock.json` and `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json` for the release version.
- **Exception process**:
  - Record any scope exception with its reason, impact and rollback in the feedback loop.

## Feedback Loop

- [x] Use version 0.55.0 for the changed package. Update the manifest, workspace lock and selected packaging fixture together. Rollback restores the former pins.

## AI Flaky tests

- [x] Accounts tests use local fixtures and SQLite.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** in the existing worktree.

## UAT Management (in orchestration context)

- [x] Lot A is verified at the accounts package boundary.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Regenerate this file from `plan/BRANCH_TEMPLATE.md` and retain both changelog histories.
- [x] **Lot A — Accounts integration and rights**
  - [x] Migrate child rights and store versioned, dated notice acceptance.
  - [x] Drop implicit play consent and add family-scoped transactions for later parental flows.
  - [x] Run `accounts-rights.spec.ts`, `accounts-model.spec.ts`, `accounts-calls.spec.ts`, `accounts-attacks.spec.ts`, and `accounts-stop-list.spec.ts`.
  - [x] Check release metadata with `packaging/prepare-artifacts.spec.ts` and `packaging/artifacts-tuple.spec.ts`.
  - [x] Record proof and commit slices.
