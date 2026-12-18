# feat(remote): share one controlled session between code chat and terminal

## Objective
- [x] Build the browser lane of Remote chat on AppChrome #1274 at 474706a03.

## Scope / Guardrails
- [x] Preserve one terminal allocation. Keep live chat in bounded memory and require workstation consent.
- [x] Use the existing control grant for all three permission decisions and literal messages.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/ui/**`
  - `packages/remote/src/broker/**`
  - `packages/remote/src/server/**`
  - `packages/remote/src/chat/**`
  - `packages/remote/src/main.ts`
  - `packages/remote/src/audit/**`
  - `packages/remote/deploy/sql/**`
  - `packages/remote/Makefile`
  - `packages/remote/README.md`
  - `packages/remote/scripts/**`
  - `packages/chat-server/**`
  - `packages/cluster-mesh/**`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - `packages/remote/tests/**`
  - `packages/remote/build.mjs`
  - `packages/remote/equivalence.json`
  - `packages/remote/package*.json`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Document reason, impact and rollback before any exception.

## Feedback Loop
- [x] Merge origin/feat/rcc-mesh through 726dd5b49.
- [x] Merge origin/feat/rcc-commands through a941130ba.
- [x] Merge origin/feat/rcc-transport through 9d453f19e.
- [x] Merge origin/feat/rcc-mesh through 5ec7df588.
- [x] Merge origin/feat/rcc-commands through dce67ccdd.
- [x] Merge origin/feat/rcc-commands through 763d3f1c3.
- [x] Merge origin/feat/rcc-projection through 0c1176edf.
- [x] Merge origin/feat/rcc-projection through bd2e6ed89.
- [x] Merge origin/feat/rcc-commands through 96284119a.
- [x] Merge origin/feat/rcc-commands through fd9359577.
- [x] Merge origin/feat/rcc-commands through f2b11b280.
- [x] Merge origin/feat/rcc-commands through dead7edf4.
- [x] Merge origin/feat/rcc-commands through 6d12d5470.
- [x] Merge origin/feat/rcc-commands through d45386afd.
- [x] Merge origin/feat/rcc-commands through 1a2b2b8ab.
- [x] Merge origin/feat/rcc-commands through 24a7badfa.
- [x] Merge origin/feat/rcc-commands through d6408474a.
- [x] Merge origin/feat/rcc-commands through 1b1a6a19f.
- [x] Merge origin/feat/rcc-commands through 073ae6e5e.
- [x] Merge origin/feat/rcc-commands through 75abf56b7.
- [x] Merge origin/feat/rcc-projection through 420b52df2.
- [x] Merge origin/feat/rcc-projection through 5e7126ef2.
- [x] Merge origin/feat/rcc-projection through 5e006ddb8.
- [x] Merge origin/feat/rcc-projection through ea7af0872.
- [x] Merge origin/feat/rcc-projection through c5dd92207.
- [x] Merge origin/feat/rcc-projection through 435373807.
- [x] Merge origin/feat/rcc-projection through ae3ff5bdc.
- [x] Merge origin/feat/rcc-projection through c2fee26cd.
- [x] Merge origin/feat/rcc-projection through 92c0cd6a8. Retain the identical chat-core pin once and keep L1 styles.
- [x] Merge origin/feat/rcc-projection through 441549cdb.
- [x] Merge origin/feat/rcc-projection through 4b8b6465a.
- [x] Merge origin/feat/rcc-projection through 0fe9b53c3.
- [x] Merge origin/feat/rcc-projection through f11205bb7.
- [x] Merge origin/feat/rcc-projection through f2090e782.
- [x] Merge origin/feat/rcc-projection through 857b34c29.
- [x] Merge origin/feat/rcc-projection through 4564df244.
- [x] Merge origin/feat/rcc-projection through 0b385e9f7.
- [x] Merge origin/feat/rcc-projection through e617151f2.
- [x] Merge origin/feat/rcc-projection through a453c166c.
- [x] Merge origin/feat/rcc-projection through 2d6f16b78.
- [x] Merge origin/feat/rcc-projection through c23533089.
- [x] BR1279-EX2 Integrate shared contracts, candidate pins, HTTP and broker lots from #1275–#1278 in dependency order. Keep upstream tests and Make targets. Revert the corresponding merge to withdraw an integration.
- [x] Cancel the SSE response reader explicitly on selection change.
- [x] Merged origin/feat/rcc-transport #1275 at 702e8916b for broker-issued tab references. Broker edits remain upstream.
- [x] BR1279-EX1 Import main #1267 verbatim as the common base for #1275. No lane edits to Pages or Makefile. Revert the merge to withdraw the base update.
- [ ] Check published Elements chat-code and broker contracts before handoff.
- [ ] Verify GitHub checks and review threads. Leave merge to the conductor.

## AI Flaky tests
- [x] Synthetic browser fixtures only. Live provider qualification belongs to G1.

## Orchestration Mode (AI-selected)
- [x] Multi-branch, test-rcc-ui on 9965 / 6165 / 1965. Coordinate with mesh, transport, projection and commands.

## UAT Management (in orchestration context)
- [ ] Exercise FR/EN at 1440, 1024 and 390 px, focus, IME, drawer, terminal continuity and revocation.

## Plan / Todo (lot-based)
- [x] U1 Bundle same-origin assets and check terminal-csp.test.ts.
- [x] U3 Share the terminal controller and verify grant loss in terminal-ui.test.ts.
- [x] U2a Separate confirmed workstation setup commands and explain consent.
- [x] U2 Adapt the catalogue, onboarding and selection in catalogue-ui.test.ts.
- [x] U4a Pin published chat-core types and the incremental SSE parser in both install topologies.
- [x] U4b Bound bootstrap and resume named SSE with the last applied event.
- [x] U4 Resume the authenticated SSE reader in chat-reader.test.ts.
- [x] U5a Project bounded turns, ordered blocks and independent approval outcomes.
- [x] U5b Retain message nodes, scroll position, tool expansion and escaped static output.
- [x] U5 Project ordered messages and tool output in chat-model.test.ts.
- [x] U6a Fence literal input and approval POSTs with one pending receipt per selection.
- [x] U6b Bind the reader and volatile draft to the active terminal generation.
- [x] U6 Verify literal send and receipt handling in chat-ui.test.ts.
- [x] U7a Render controlled three-way requests and an IME-safe literal composer.
- [x] U7 Verify three controlled decisions, stale requests and expiry in chat-ui.test.ts.
- [x] U8a Mount one conversation beside the terminal with shared control and focus.
- [x] U8b Fit panes to the viewport and distinguish terminal and chat submission.
- [x] U8c Chromium on synthetic events at 1440, 1024 and 390 px. Fix navigation overlap and verify pane switching under CSP.
- [x] P6 Stage the first complete terminal repaint after a gap, credit segments and restart interrupted recovery as observer.
- [x] U7b Reconcile bootstrap receipts and ignore unqualified or stale approval handles.
- [x] U7c Require a fresh control epoch on source revision changes and retire expired requests.
- [x] U8d Route controlled pane and session intents through the existing controller.
- [x] U8 Preserve panes and keyboard ownership in browser-gate and live-shell-ui.test.ts.
- [x] U8e Clear drafts, terminal output, chat content and approval aliases on opt-out.
- [x] U8f Verify release then close on the terminal channel independently of catalogue credit.
- [ ] Run Remote build, standalone, workspace, packed and browser checks.
