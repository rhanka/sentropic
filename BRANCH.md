# Feature: Workspace store inventory and provider contract

## Objective
- [x] Scope S0 and S1 to the read-only baseline and the versioned contract consumed by h2a H1.

## Scope / Guardrails
- [x] Verify `feat/workspace-store-s0-s1` in `tmp/wstore-s01` at `origin/main`.
- [x] Verify `API_PORT=9015 UI_PORT=5215 MAILDEV_UI_PORT=1115 ENV=test-wstore`.
- [x] Open a draft PR with the package version selected later at integration.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/workspace-store-inventory.mjs`
  - `packages/cluster-mesh/src/workspace-store/**`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/modules/contracts.ts`
  - `packages/cluster-mesh/src/loaders/workspace-store/**`
  - `packages/cluster-mesh/tests/workspace-store.spec.ts`
  - `packages/cluster-mesh/tests/workspace-store-*.spec.ts`
  - `packages/cluster-mesh/tests/packaging/workspace-store.spec.ts`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/package.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Plan / Todo (lot-based)
- [x] **Lot S0 — Inventory**
  - [x] RED: seven private installs need cohort accounting and terminal status alone supplies no cleanup authority.
  - [x] Record allocated checkout, dependency, build and scratch bytes, engine totals, timed projections and unknowns in local evidence.
- [x] **Lot S1 — Provider contract**
  - [x] RED → GREEN: change Node ABI or rebuild policy and obtain distinct keys in `tests/workspace-store.spec.ts`.
  - [x] RED → GREEN: packed consumer proves a lazy root, a metadata-only probe and a typed refusal in `tests/packaging/workspace-store.spec.ts`.
  - [x] Expose the receipt and broker port types through the guarded leaf and document the H1 contract.
  - [x] Run cluster-mesh source, typecheck, lint and installed-package gates.
- [x] **Lot S2 — Local builder, broker and collection**
  - [x] Fold PR #1127 review into inventory sizing and the V1 lease contract.
  - [x] RED → GREEN: run npm without lifecycle scripts and verify same-parent publication in `tests/workspace-store-publication.spec.ts`.
  - [x] RED → GREEN: replay durable reservations and fence takeover/detach in `tests/workspace-store.spec.ts` and the installed consumer.
  - [x] RED 3 → GREEN: recover interrupted trash purge without changing shared inodes in `tests/workspace-store-gc.spec.ts`.
  - [x] Compare the full cluster-mesh runs on the branch and `origin/main` below load 16.
- [x] **Lot S3 — Attach and materialize npm dependencies**
  - [x] RED → GREEN: resolve workspace peers and reverse dependents by lockfile path, and name missing rebuilds in `tests/workspace-store-view.spec.ts`.
  - [x] RED → GREEN: qualify an installed attached view and private npm install, ci and rebuild, verify the sibling and drain the detached lease.
- [x] **Review S2/S3**
  - [x] Journal materialization and require positive ownership before replay.
  - [x] Fence every lease admission and view operation with the durable lane generation.
  - [x] Collect only journaled staging within the combined budget and replay private tombstones.
  - [x] Reject mount boundaries before sealing or reusing dependency files.
  - [x] Sync the trees directory when adopting a verified winner.
- [x] **Review S2/S3 fixes round 2**
  - [x] Persist switch completion before releasing the backup inode and allow a fresh attachment to materialize.
  - [x] Fence local view paths to the directory authorized for the recorded lane owner and generation.
  - [x] Clean only the stage created in the same view operation under the exclusive lock.
- [x] **Review S2/S3 fixes round 3**
  - [x] Collect the recorded empty retired view after interruption on completed replay and fresh attachment.
- [x] **Review S2/S3 fixes round 4**
  - [x] Journal a random retirement name before the switch and preserve empty replacements outside that name on recovery.
  - [x] Refuse a switch journal without a retirement name, with no legacy collection or renaming.
- [x] **Release**
  - [x] Merge `origin/main`, bump cluster-mesh to 0.29.1 with the workspace store CHANGELOG entry and selected fixture pin.
