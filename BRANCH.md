# feat(remote): share one controlled session between code chat and terminal

## Objective
- [x] Build the browser lane of Remote chat on origin/feat/remote-ds-app-shell #1274 at 474706a03.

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
  - `packages/remote/deploy/requests/sentropic-remote.md`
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
- [x] Adopt the 20:20 owner spelling and cluster enrollment command. Keep two separate copy actions. Show an upgrade hint for clients without cluster enroll.
- [x] The conductor cancelled run 50421199425 at 20:07 for queue capacity. No Remote runner started.
- [x] Included the locked packed mesh probe via origin/feat/rcc-projection, retaining the same 0.32.0 runtime.
- [x] Integrated origin/main at f09a5c02f after #1274 landed. The product tree is unchanged.
- [x] Version the private Remote feature at 0.1.0 and regenerate both locks through Make. No registry publication.
- [x] Integrated origin/main at 3a91440b1 (#1270). Only the Remote package and lock versions changed.
- [x] Aligned the local adapter with DS #497 commit 0ef20b683. Send sessions and submit intents and expose only display fields on controlled permission blocks.
- [x] React to mixed-version discovery timeout immediately and recover on late qualified capabilities while retaining the same terminal.
- [x] The conductor cancelled the earlier run 50400500114 during queue saturation. Its Remote job never started.
- [x] BR1279-EX3 The local edge returned 404 for chat bootstrap. Stage only the chat prefix in the platform request. No deployment or cluster change. Remove this prefix to revert to terminal-only routing.
- [x] Merged origin/feat/rcc-mesh #1277 at 27e386303, origin/feat/rcc-transport #1275 at 30c619dab, origin/feat/rcc-projection #1276 at dadf11307 and origin/feat/rcc-commands #1278 at a941130ba. Retained L1 styles alongside the shared chat-core pin.
- [x] U5 Drop evicted DOM blocks when the next event belongs to the same turn.
- [x] U6–U7 Exercised the UI, HTTP routes, step-up broker, trunk vectors, native receipts and audit for literal Unicode and all three decisions.
- [x] U7 Retire refused native handles and distinguish wire size errors from control loss.
- [x] U8 Name terminal shortcuts by the keys they send. Only structured approval controls can promise a decision.
- [x] Updated the two grant-expiry selectors to the explicit terminal input label after the full suite caught stale lookups.
- [x] BR1279-EX2 Integrate shared contracts, candidate pins, HTTP and broker lots from #1275–#1278 in dependency order. Keep upstream tests and Make targets. Revert the corresponding merge to withdraw an integration.
- [x] Cancel the SSE response reader explicitly on selection change.
- [x] BR1279-EX1 Import main #1267 verbatim as the common base for #1275. No lane edits to Pages or Makefile. Revert the merge to withdraw the base update.
- [x] Verified the broker contracts. The local adapter follows the planned Elements API pending the chat-code release (DS #497).
- [x] Checked PR review threads. No open findings.
- [ ] Wait for GitHub checks. Leave merge to the conductor.

## AI Flaky tests
- [x] Synthetic browser fixtures only. Live provider qualification belongs to G1.

## Orchestration Mode (AI-selected)
- [x] Multi-branch, test-rcc-ui on 9965 / 6165 / 1965. Coordinate with mesh, transport, projection and commands.

## UAT Management (in orchestration context)
- [x] Exercise FR/EN at 1440, 1024 and 390 px, focus, IME, drawer, terminal continuity and revocation.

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
- [x] Typecheck, lint, build and test standalone, workspace and packed installs. Each passed 600 tests with 39 skipped. Dedicated PostgreSQL passed 45/45, manifests 70/70 and pipeline 32/32.
- [x] Candidate browser, startup, restart and strict interop gates passed. All 20 legacy client cases passed against the same broker and packed dependencies.
- [ ] Qualify the published Elements entry and opted-in native providers in G1 when available.
