# feat(remote): audit and deliver live code chat commands

## Objective
- [x] Deliver literal prompts and three permission choices to the controlled CLI with native receipts.

## Scope / Guardrails
- [x] Keep commands on the existing allocation. No transcript persistence or automatic retries.
- [x] Use Make in tmp/clones/rcc-commands with API_PORT=9964 UI_PORT=6164 MAILDEV_UI_PORT=1964 ENV=test-rcc-commands.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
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
  - `packages/remote/scripts/**`
  - `packages/remote/package*.json`
  - `package-lock.json`
  - `packages/remote/equivalence.json`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - `packages/remote/src/audit/**`
  - `packages/remote/src/broker/**`
  - `packages/remote/src/server/**`
  - `packages/remote/src/chat/**`
  - `packages/remote/src/main.ts`
  - `packages/remote/tests/**`
  - `packages/remote/README.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.

## Feedback Loop
- [x] Merged origin/feat/rcc-transport 74098d97f for Remote 0.1.0. Verified the shared server sources against origin/feat/rcc-ui 7db14a9c9, which already contains a941130ba.
- [x] Merged origin/feat/rcc-projection 05ea1b396 including origin/feat/rcc-mesh 27e386303 for discovery timeouts and locked package tests.
- [x] BR1278-EX3. Merged origin/main 59c70f8fe with unchanged upstream files and reconciled the AppChrome locks and relocation hashes. Roll back with that merge.
- [x] Merged origin/feat/rcc-mesh through 5ec7df588 for packed approval coverage and the bundled 0.32 module range.
- [x] BR1278-EX2. Include the mesh catalogue and registry test to qualify the sibling version bump. Roll back with that dependency.
- [x] Merged 0c1176edf from origin/feat/rcc-projection for inert historical capabilities on reconnect.
- [x] Merged origin/feat/rcc-projection at bd2e6ed89. Closing a parked feed settles pending receipts and keeps only cursor checkpoints.
- [x] Merged 420b52df2 from origin/feat/rcc-projection to bind aliases to the controller epoch.
- [x] Merged 5e7126ef2 from origin/feat/rcc-projection for R3 continuation and mesh ownership tests.
- [x] Merged 5e006ddb8 from origin/feat/rcc-projection for shared broker and route composition.
- [x] Merged ea7af0872 from origin/feat/rcc-projection for R8 SSE resume coverage.
- [x] Merged c5dd92207 from origin/feat/rcc-projection for R8 continuous SSE.
- [x] Merged c2fee26cd from origin/feat/rcc-projection for the T1 encoder dependency alongside R1.
- [x] Merged a71fe2dc5 from origin/feat/rcc-transport for R3 authenticated watch dispatch.
- [x] Merged 784eb21ee from origin/feat/rcc-transport for R3 independent watch credit.
- [x] Merged 64e263812 from origin/feat/rcc-transport for R1 directional commands.
- [x] Merged d6a920ab3 from origin/feat/rcc-transport for M4 candidate build.
- [x] Merged 441549cdb from origin/feat/rcc-projection for T1 stream encoder.
- [x] Merged 4b8b6465a from origin/feat/rcc-projection for M4 fixtures.
- [x] Merged 0fe9b53c3 from origin/feat/rcc-projection for M3 watch checks.
- [x] Merged f11205bb7 from origin/feat/rcc-projection for M2 permission profile.
- [x] Merged origin/feat/rcc-mesh M1 via origin/feat/rcc-projection f2090e782. Shared package changes come from sibling merges.
- [x] BR1278-EX1. Import the package-local Makefile from transport to exercise candidate mesh builds. Revert with the transport dependency when rolling back.
- [x] Merged 857b34c29 from origin/feat/rcc-projection for R7 route admission.
- [x] Merged 4564df244 from origin/feat/rcc-projection for R6 bound view continuation.
- [x] Merged 31d20b29d from origin/feat/rcc-transport for R2 relocation inventory.
- [x] Merged 36d8389ba from origin/feat/rcc-transport for R2 share revision checks.
- [x] Merged e617151f2 from origin/feat/rcc-projection for R5 pending aliases.
- [x] Merged a453c166c from origin/feat/rcc-projection for R5 journal.
- [x] Merged 2d6f16b78 from origin/feat/rcc-projection for R4 chat projection.
- [x] Merged c23533089 from origin/feat/rcc-projection for R6 cursors.
- [x] Merged origin/feat/rcc-transport at 702e8916b for R2 live mapping checks.
- [x] Preserve allow-once, allow-always and deny. Report missing capabilities explicitly.

## AI Flaky tests
- [x] Use deterministic broker and native peer fixtures.

## Orchestration Mode (AI-selected)
- [x] Multi-branch with mesh, transport, projection and UI lanes. Target main without merging.

## UAT Management (in orchestration context)
- [ ] Integrated browser and native verification with the conductor on the candidate.

## Plan / Todo (lot-based)
- [x] Confirm the branch, design, baseline and isolated Make gates.
- [x] R9 Add metadata-only audit events and test storage failure in chat-audit.test.ts.
- [x] R9 Verify unmatched chat intents in audit-pg.test.ts on migrated PostgreSQL.
- [x] R10 Serialize with terminal input and recheck mapping, lease and authority after audit.
- [x] R10 Race expiry, revocation and PTY input in step-up-and-authorizer.test.ts.
- [x] R11 Bound reservations and fence opposite decisions across tabs.
- [x] Protect the native alias and stable display ID against independent reuse.
- [x] R11 Exercise duplicates, conflicts and restart in chat-commands.test.ts.
- [x] Limit queued admission to one command per feed and verify failure recovery.
- [x] Register R9 through R11 in the Remote relocation inventory.
- [x] R12 Bind POST routes to exact Origin, session, view, epoch and source revision.
- [x] R12 Prepare literal sx.input under the current epoch and check the encoded size.
- [x] R12 Validate literal prompts and dispatch sx.input with the current epoch.
- [x] R12 Test guarded POSTs, Unicode, oversize and stale state in chat-routes.test.ts.
- [x] R13 Resolve controller-only aliases and bind sx.permission to the exact request.
- [x] R13 Test all choices, changed requests and expired control.
- [x] R14 Correlate native receipts and timeout notices with the active SSE reader.
- [x] R14 Reconcile native receipts and report uncertainty to the reader.
- [x] R14 Test delayed receipts, timeout and loss without retry.
- [x] Require a new controller epoch after a capability revision or a source gap.
- [x] Document command headers, limits, delivery and recovery in packages/remote/README.md.
- [ ] Verify Remote builds and tests on the candidate.
- [ ] Check CI and close review findings.
