# feat(remote): project live workstation chat and resume authorized SSE readers

## Objective
- [x] Read the opted-in CLI on its existing terminal mapping. Keep bounded volatile history behind an interface and never submit a model turn.

## Scope / Guardrails
- [x] Preserve terminal flow control and mutation authority. Expose no native request aliases in browser data.
- [x] Use Make with API_PORT=9963 UI_PORT=6163 MAILDEV_UI_PORT=1963 ENV=test-rcc-projection.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/chat/**`
  - `packages/cluster-mesh/src/trunk/**`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/chat-server/**`
  - `packages/remote/Makefile`
  - `packages/remote/build.mjs`
  - `packages/remote/src/ui/**`
  - `packages/remote/tests/browser-gate/gate-driver.mjs`
  - `packages/remote/tests/fixtures/ui/browser.ts`
  - `packages/remote/tests/*-ui.test.ts`
  - `packages/remote/tests/mesh-dedicated-origin.test.ts`
  - `packages/remote/README.md`
  - `packages/remote/tests/packed/**`
  - `packages/remote/src/server/jcs-wire.ts`
  - `packages/remote/src/server/trunk-v1-static.ts`
  - `packages/remote/tests/trunk-v1-static.test.ts`
  - `packages/remote/scripts/**`
  - `packages/remote/equivalence.json`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - `packages/remote/src/broker/**`
  - `packages/remote/tests/chat-view.test.ts`
  - `packages/remote/tests/chat-watch.test.ts`
  - `packages/remote/src/server/chat*.ts`
  - `packages/remote/src/server/remote.ts`
  - `packages/remote/src/main.ts`
  - `packages/remote/tests/chat/**`
  - `packages/remote/package*.json`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Document reason, impact and rollback before exceptions.

## Feedback Loop
- [x] BR1276-EX2. Bring in #1270 and #1274 from origin/main to reconcile lockfiles and inventory. Preserve the exact upstream shell and tests. Revert the sync commits together for rollback.
- [x] Merged origin/feat/rcc-transport through 30c619dab including origin/feat/rcc-mesh 27e386303. Use the locked consumer for the packed probe flagged in CI job 155556163545.
- [x] Merged origin/feat/rcc-transport at 9d453f19e and origin/feat/rcc-mesh through 5ec7df588 for the corrected 0.32 comments range and packed permission checks.
- [x] Merged origin/feat/rcc-transport through 697d4b0fc including origin/feat/rcc-mesh 76806d64c for X0 and R3 tests.
- [x] Merged origin/feat/rcc-transport through a71fe2dc5 for R3 live subscriptions.
- [x] Merged origin/feat/rcc-transport through 784eb21ee for the R3 credit ledger.
- [x] Merged origin/feat/rcc-transport through 64e263812 for R1 validated directions.
- [x] Merged origin/feat/rcc-mesh through 7a436e37f for the T1 cursor-aware SSE encoder.
- [x] BR1276-EX1. Before publication, use T1 from the sibling source in development and verified archives in the packed consumer. Remove the package Makefile wiring once pinned.
- [x] Merged origin/feat/rcc-mesh through 3adc090cc for M4 encoded fixtures.
- [x] Merged origin/feat/rcc-mesh through 443c8643d for the M3 reader contract.
- [x] Merged origin/feat/rcc-mesh through aebcc9118 for M2 closed status shapes and refusal vectors.
- [x] Merged origin/feat/rcc-mesh through b5c7909e1 for the M1 turn profile.
- [x] Merged origin/feat/rcc-transport through 31d20b29d for share-revision checks and relocation inventory.
- [x] Merged origin/feat/rcc-transport at 702e8916b for R2 authenticated mappings.
- [x] Integrate M2 and T1 from feat/rcc-mesh and R2 and R3 from feat/rcc-transport when available.

## AI Flaky tests
- [x] No model calls or flaky exceptions.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Conductor owns integration and merge.

## UAT Management (in orchestration context)
- [ ] On the integrated build, verify live output during PTY traffic, two tabs, disconnect, permission refresh and revoke.

## Plan / Todo (lot-based)
- [x] Confirm lane isolation and baseline.
- [x] R4 project sanitized messages and tool events. Cover ordering, decisions and truncation in tests/chat/projection.test.ts.
- [x] R5 bound journal and pending state. Exercise gaps, conflicts, expiry and revoke in tests/chat/store.test.ts.
- [x] R6 seal view checkpoints. Test tamper, rollover, ninth stream and continuation in tests/chat/cursor.test.ts.
- [x] R7 mount guarded bootstrap. Test owner, origin, no-store and terminal-only responses in tests/chat/routes.test.ts.
- [x] R8 stream continuous SSE. Cover slow readers, heartbeats, reconnect, UTF-8 and abort in tests/chat/stream.test.ts.
- [x] Run Remote typecheck, build, standalone, workspace, packed, database, browser, image and strict interop gates.
- [ ] Confirm green CI and close PR reviews. The previous run was cancelled by the account owner.
- [x] R6a authenticate bounded stream positions with a generation key.
- [x] R4a map ordered output, errors and preview metadata to named events.
- [x] R4b project native prompts, permissions, receipts and capability snapshots.
- [x] R5a enforce replay and memory bounds independently from terminal credit.
- [x] R5b scope pending actions to one live reader and strip stale handles.
- [x] R6b reseal parked checkpoints only on the original broker channel for thirty seconds.
- [x] Track the new projection and test paths in the relocation inventory.
- [x] R7a authorize the two GET routes and return bounded snapshots from a single watch.
- [x] R8a pin chat-core 0.3.4 and consume chat-server 0.5.0 from source and verified tarball.
- [x] Merged origin/feat/rcc-transport through d6a920ab3 with both package candidate checks.
- [x] R8b stream one bounded frame per pull and release independent watch credit on drain.
- [x] R8c cover drain, abort, idle ping, tools, rollover and 320 split Unicode deltas.
- [x] R7b mount the read routes on the shared broker and verify the complete watch path.
- [x] R5c fence every actionable approval to the current controller epoch.
- [x] R5d restore a safe boundary after sequence loss and retain current capability state on eviction.
- [x] R6c purge the old reader immediately on parking and resume only the authenticated applied position.
- [x] R6d keep historical capability snapshots inert during catch-up.
- [x] R8d surface unavailable discovery immediately and accept a later capability snapshot.
- [x] Sync origin/main through 0ef0a7ef1 for session probe handling.
- [x] Sync origin/main through 6afd46cb1 for session probe coverage.
- [x] Sync origin/main through 8bf1880fe for AppChrome and locked design dependencies.
- [x] Sync origin/main through 378cb28c0 for shared shell layout.
- [x] Sync origin/main through 850c6db03 for shared document styles.
- [x] Sync origin/main through dff9808bc for terminal theme and keys.
- [x] Sync origin/main through db4f566cc for account actions.
- [x] Sync origin/main through 35cb87318 for workstation enrolment guidance.
- [x] Sync origin/main through 371384701 for session grouping.
- [x] Sync origin/main through cf67d2774 for mobile controls and language switching.
- [x] Sync origin/main through 51c38b6a9 for responsive shell tests.
- [x] Sync origin/main through f09a5c02f for the integrated session recovery tests.
