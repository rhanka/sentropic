# feat(remote): bind live chat transport to an authorized terminal view

## Objective
- [x] Use the existing terminal mapping and trunk for opt-in structured chat.

## Scope / Guardrails
- [x] Keep references in memory. Preserve terminal credit, generations and authority. No transcript storage or deployment.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/broker/**`
  - `packages/remote/src/server/**`
  - `packages/remote/tests/**`
  - `packages/remote/package*.json`
  - `packages/remote/equivalence.json`
  - `packages/remote/Makefile`
  - `packages/remote/README.md`
  - `packages/remote/scripts/verify-packed-consumer.mjs`
  - `package-lock.json`
  - `packages/chat-server/package.json`
  - `packages/chat-server/src/index.ts`
  - `packages/chat-server/tests/sse.spec.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/src/trunk/**`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Document rationale, impact and rollback before exceptions.

## Feedback Loop
- [x] BR1275-EX1. Registry lacks mesh 0.32.0. Extend the Remote package Makefile source condition and packed verification to use M4 until publication. Remove the condition and candidate check with the registry pin.
- [x] Record R2 file hashes and additions in equivalence.json after the relocation checks identified drift.
- [x] Updated origin/feat/rcc-mesh to 5ec7df588 for the comments module version bound and packed permission tests. No local mesh production changes.
- [x] Updated origin/feat/rcc-mesh to 76806d64c for the M4 export inventory and ownership checks. Its T1 commit is inherited unchanged.
- [x] Merged origin/feat/rcc-mesh through M4 at 3adc090cc (#1277). Mesh production sources are inherited only. Integrate #1277 first.

## AI Flaky tests
- [x] Deterministic broker and wire fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Transport uses test-rcc-transport on 9962/6162/1962.

## UAT Management (in orchestration context)
- [ ] Integrated UAT covers two tabs, reconnect, old peer feedback and terminal responsiveness with a stalled reader.

## Plan / Todo (lot-based)
- [x] Check branch and inspect existing broker, static adapter and test targets.
- [x] R2. Issue browser-only references and resolve live mappings under the current owner and observe predicate.
- [x] Exercise forged fields, copied SIDs, wrong scope, stale sockets and replacement in tests/chat-view.test.ts.
- [x] Verify R2 in standalone and workspace with 506 passes and 39 skips per topology.
- [x] Pin 0.32.0 in source and packed gates pending registry release.
- [x] R1. Adapt validated mesh directions and measure encoded commands before sending.
- [x] Exercise common vectors and mixed peers in tests/trunk-v1-static.test.ts.
- [x] R3a. Add a bounded watch with discovery timeout and cumulative drain acknowledgements.
- [x] R3. Subscribe once per mapping and replenish independent bounded credit after drain.
- [x] Bootstrap once via `watchChat(view, { onEvent, onUnavailable, onClose }, checkpoint?)`. Resolve onEvent after drain. Park only on transport loss.
- [x] Cover timeout, late discovery, slow readers, PTY and close in tests/chat-watch.test.ts.
- [x] Test resume credit, reversed drains, invalid subscriptions, byte exhaustion and immediate revocation.
- [x] Verify 697d4b0fc with 515 passed and 39 skipped per topology, 45 DB, 70 manifest, 32 pipeline and 20 strict interop cases. Typecheck, lint, build and image smoke passed.
- [x] Verify mesh 0.32.0 archive SHA-256 f482ad7411d5f2923247f2481075a290472a6c5a9c4de6154e4661b38fc59ff4 from #1277.
- [x] Verify 9d453f19e with 515 packed tests passed and 39 skipped. Candidate image ca1fe0bc410f passed smoke, 20 strict interop cases and browser control including 300 s expiry.
- [x] Run clean-node-modules and down in test-rcc-transport.
- [x] Merged origin/feat/rcc-mesh at 726dd5b49. Keep the main checklist in the tree and this plan on the PR. Application sources are unchanged since qualification.
- [x] The conductor cancelled draft run 50397865607 for queue capacity. Its Remote check had no runner and no steps.
- [x] BR1275-EX2. Use the locked consumer in packages/cluster-mesh/tests/remote/sx-packed.mk. Run 50406731144 rejected its unlocked install. Roll back when upstream provides equivalent verification. The packed vectors and all 31 install policy tests passed locally.
- [ ] Wait for CI on the final head and close any review findings before handoff.
