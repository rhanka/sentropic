# Feature: Games parental accounts (`feat/games-parental`)

## Objective

- [x] Integrate the accounts package from the accounts branch and implement Lot A of the games parental design and screen contract.

## Scope / Guardrails

- [x] Use the isolated `tmp/parental` worktree and test environment `test-games-parental`.
- [x] Use repository Make targets and one test worker for focused validation in the isolated test environment.
- [x] Leave the origin/main merge open for review.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-PARENTAL-A.md`
  - `.h2a/REPORT-MERGE-MAIN.md`
  - `packages/cluster-mesh/src/accounts/**`
  - `packages/cluster-mesh/tests/accounts-*.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/accounts/**`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/CHANGELOG.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - `packages/cluster-mesh/package.json`
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/package.json`
- **Exception process**:
  - [x] Record each exception ID, reason, impact and rollback in `## Feedback Loop`.

## Feedback Loop

- [x] `BRGP-EX1` — Align the manifest, root and API locks, selected fixture, memory publisher, catalog, registry and package-surface specs, and Remote candidate with cluster-mesh 0.55.0. This admits both release lines for feedbacks and preserves the contracts 0.3.4 requirement and chat-ui candidate from main. Rollback restores the release pins, compatibility bounds and assertions together.
- [ ] `BRGP-FL1` — `blocked`: Git could not create the worktree's index lock because the filesystem is read-only. The resolved working files are ready to stage when the index is writable.
- [ ] `BRGP-FL2` — `attention`: The SQLite restore case in `accounts-attacks.spec.ts` exceeded the 5 s timeout on two runs with the default container storage. The other 89 accounts tests passed both times. All 44 cases in that spec passed when its temporary SQLite file was on container tmpfs.

## AI Flaky tests

- [x] Accounts tests use local fixtures and SQLite.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** (one integrated test cycle in the existing worktree)
- [ ] **Multi-branch**

## UAT Management (in orchestration context)

- [x] Run Lot A checks at the accounts package boundary in the integrated worktree.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Use the headings and checklist structure in `plan/BRANCH_TEMPLATE.md`.
- [x] **Lot A — Accounts integration and rights**
  - [x] Migrate child rights and store versioned, dated notice acceptance.
  - [x] Drop implicit play consent and add family-scoped transactions for later parental flows.
  - [x] Run `accounts-rights.spec.ts`, `accounts-model.spec.ts`, `accounts-calls.spec.ts`, `accounts-attacks.spec.ts`, and `accounts-stop-list.spec.ts`.
  - [x] Check release metadata with `packaging/prepare-artifacts.spec.ts` and `packaging/artifacts-tuple.spec.ts`.
  - [x] Record proof and commit slices.

- [ ] **Lot B — Integrate origin/main**
  - [x] Preserve accounts and feedbacks exports and changelog entries alongside the chat-ui change from PR #1379.
  - [x] Align cluster-mesh 0.55.0 metadata and record registry coverage for the feedbacks range.
  - [ ] Stage the merge resolutions.
  - [ ] Lot gate
    - [x] `make typecheck-cluster-mesh`
    - [x] Pass `accounts-rights.spec.ts`, `accounts-model.spec.ts`, `accounts-calls.spec.ts`, and `accounts-stop-list.spec.ts` with `make test-cluster-mesh SCOPE=tests/accounts-`.
    - [ ] Pass `accounts-attacks.spec.ts` on default container storage.
    - [x] Run `accounts-attacks.spec.ts` with the container temporary directory on tmpfs to check the restore timeout.
    - [x] `make test-cluster-mesh SCOPE=tests/modules/registry.spec.ts`.
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/prepare-artifacts.spec.ts`.
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/package-surface.spec.ts`.
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/artifacts-tuple.spec.ts` in the cold suite, with three installed-consumer skips.
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/lock-integrity.spec.ts`.
