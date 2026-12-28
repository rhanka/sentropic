# Feature: Remote conversation and shared chat components

## Objective
- [x] Use the approved pane, conversation, composer and request cards with real session data.

## Scope / Guardrails
- [x] Work offline in remote-chat on feat/remote-site-chat with ENV=test-remote-chat last. Loopback synthetic preview only.
- [x] Preserve command, answer and request protocols, drafts, CSP and reconnect behavior.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-ui/**`
  - `packages/remote/src/ui/catalogue/**`
  - `packages/remote/src/ui/i18n/messages.ts`
  - `packages/remote/src/ui/ds/**`
  - `packages/remote/src/ui/terminal/**`
  - `packages/remote/package.json`
  - `packages/remote/Dockerfile` (BR02-EX3, inherited only)
  - `packages/remote/Dockerfile.dockerignore` (BR02-EX3, inherited only)
  - `packages/remote/Makefile` (BR02-EX3, inherited only)
  - `packages/remote/package-lock.json` (BR02-EX3, inherited only)
  - `packages/remote/src/ui/i18n/text.ts` (BR02-EX3, inherited only)
  - `package-lock.json` (BR02-EX3/4/5, retain each product's dependency tree)
  - `packages/remote/README.md` (BR02-EX4)
  - `packages/remote/equivalence.json` (BR02-EX4)
  - `packages/remote/src/audit/broker.ts` (BR02-EX4)
  - `packages/remote/src/broker/broker.ts` (BR02-EX4)
  - `packages/remote/src/broker/chat-watch.ts` (BR02-EX4)
  - `packages/remote/src/chat/**` (BR02-EX4)
  - `packages/remote/src/main.ts` (BR02-EX4)
  - `packages/remote/src/server/chat-command-routes.ts` (BR02-EX4)
  - `packages/remote/src/server/chat-stream.ts` (BR02-EX4)
  - `packages/remote/src/server/remote.ts` (BR02-EX4)
  - `packages/remote/build.mjs`
  - `packages/remote/tests/**`
  - `packages/remote/src/ui/shell/**`
  - `packages/remote/src/ui/chat/**`
  - `packages/remote/tests/chat-*.test.ts`
  - `packages/remote/tests/fixtures/ui/conversation.ts`
  - `packages/pages/**` (BR02-EX5, inherited only)
  - `apps/joint/tests/image/fixtures/slow-downloads.ts` (BR02-EX5, inherited only)
  - `apps/joint/tests/image/fixtures/stack.ts` (BR02-EX5, inherited only)
  - `packages/site-header/src/**` (BR02-EX5, shared header integration)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
  - `packages/remote/src/ui/session-controls/**`, `packages/remote/tests/stop-order-ui.test.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`
- **Exception process**:
  - [x] BR02-EX5. Merge Pages #1388 at 345b20ec97 and retain Remote's approved Svelte shell. Preserve both header behaviours and lock trees. Check the full delta against ac501503f8 and the Remote delta against the Pages parent. Revert the merge as a unit to roll back.
  - [x] BR02-EX4. Integrate the approved answer head fcb4f3fb20 with its unchanged broker, dependencies and tests. Check C2 against that parent. Preserve the Svelte host and guard late answers. Roll back the merge as a unit.
  - [x] BR02-EX1. The conductor requested integration of phone answers. Check C2 against the approved parent and verify that Pages and site-header match base 03c2c0cda7 byte-for-byte. No edits allowed there. Revert the merge as a unit if integration fails.
  - [x] BR02-EX2. Adapt the conversation test fixture to the Svelte surface, retaining compatibility with the DOM host. No runtime change. Revert with its tests.
  - [x] BR02-EX3. Assemble SHELL, pin both candidates and expose the existing session channel without its terminal view for Remote. Roll back the assembly series together. No changes to server checks or stop orders.
  - [x] Record BR02-EXn with rationale, impact and rollback before expanding scope.

## Feedback Loop
- [x] BR02-EX5. Keep the next theme on Remote and the current appearance on Pages. Preserve the phone drawer's destructive actions, focus return and busy states.
- [x] Verify that one Svelte frame enables Send after cancellation and blocks it on a new workstation question in chat-composer.test.ts.
- [ ] Conductor to align published DS, chat-ui versions, locks and candidate digest before release. No unpublished pin.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Integrate the SHELL mount once its conversation contract lands.

## UAT Management (in orchestration context)
- [x] Compare 1440, 390 and 360 light and dark, keyboard, long messages and simulated mobile viewport.
- [ ] Check real signed-in phone and full CI at integration.

## Plan / Todo (lot-based)
- [x] Check conversation header, draft and send position across reconnects at 412, 768 and 1440 px.
- [x] Cover capacity refusal, reopening, takeover, guide, stop replay and passkey recovery through the conversation.
- [x] Restore visible, named invisible signs and a scroll hint on overflowing permission details without moving the decision buttons.
- [x] Verify observation, withheld drafts, deliberate stop and fresh input during replay without exposing any grid content.
- [x] Check wheel reading, return to latest and follow-up typing in the conversation. Retire the grid-only repair button flow.
- [x] Retire tests for raw keyboard entry and focus on the unmounted grid. Retain the conversation replay scenario.
- [x] Retire raw cursor-follow and terminal progress checks after removal of the grid viewport.
- [x] Remove obsolete xterm dimensions, keyboard viewport and wheel tests for the wide grid.
- [x] Retire xterm phone cell, pan and redraw assertions for the removed grid. Keep conversation reading and replay coverage.
- [x] Distinguish held and retained control, check older workstation stop refusal and exercise two tabs competing for a single share.
- [x] Check both languages and themes on the open conversation, stop, restart, lock and passkey pages.
- [x] Keep the three restart commands unchanged, localize their instructions and remove the standalone composer frame.
- [x] Exercise real summary changes with permissions, a selected question and an existing grant, including offline removal and stable send geometry.
- [x] Show the last answer's short model name only in a live conversation without host settings.
- [x] Merge fcb4f3fb20 and preserve answer outcomes, expiry and reread behavior on the conversation surface.
- [x] Check focus with the enabled send action at 1440 and 390 in both themes and wait for fallback layout.
- [x] Wait for the replacement connection before starting a recovery challenge after stop.
- [x] Offer per-session settings only from an explicit host, with no terminal fallback.
- [x] Prepare typed per-model levels and accessible grouped pickers using the design system.
- [x] Give the role intrinsic width and keep focus decoration off the message text only.
- [x] Retire unused terminal, navigation and request messages from the shipped dictionary.
- [x] Keep independent conversation readers for two tabs observing the same gate share.
- [x] Qualify search-independent decisions, touch splitter and composer fallback in Chromium.
- [x] Qualify composer delivery, refusal, isolated tabs, release by switching and the signed-in lease in the candidate driver.
- [x] Read the gate's real command result in the conversation and count input and control requests.
- [x] Expose the candidate workstation's real shell output through a per-share conversation feed in the browser gate.
- [x] Exercise answer refusal and uncertainty, delayed grants, one-line phone layout and real touch hit testing.
- [x] Restore read positions synchronously across a missing part, load failure, late offer and repair.
- [x] Exercise reacquisition and stop during screen repair and verify observation at the workstation.
- [x] Verify first send, duplicate taps, withheld grants, uncertain input, explicit retry and observe-only reopening.
- [x] Replace phone navigation to terminal questions with read-only cards, return to latest and in-place resolution.
- [x] Build the shell before package tests and release scroll observations and outstanding draws on disposal.
- [x] Enter the signed-in conversation in Chromium and exercise thread tools, replay, draft focus and card submission.
- [x] Give Remote actions distinct touch targets, inset the field and keep only session roles bold.
- [x] Keep Decisions and the phone shortcut independent of catalogue search, including live removals.
- [x] Merge SHELL cf57a92db3 and verify the two assembly digests.
- [x] Replace workstation links with bilingual instructions on read-only requests.
- [x] Remove the switcher, back arrow and automatic terminal return from this conversation.
- [x] Keep the broker controller, bracketed paste and explicit uncertainty check without a mounted terminal.
- [x] Keep session identity on one line, use a single accessible status and restore active row focus after drawer layout.
- [x] Display optional role, portfolio and parent data without grouping by unverified names.
- [x] Project only visible waiting sessions into Decisions and fold the band without requests.
- [x] Exercise first-answer acquisition, disabled gestures, expiry and loss of offer without fallback controls.
- [x] Assert a single literal post after a grant, including stale fallback events and frozen drafts.
- [x] Retire tests for the removed automatic switch back from the terminal.
- [x] Cover read-only replacement, resolution and disconnect in both locales.
- [x] Assert one responsive heading across widths and workstation updates.
- [x] Test drafts on the single composer and retain separate controller submission coverage.
- [x] Cover delayed delivery, distinct question actions, sequential reconnect frames and standalone form activation.
- [x] Match compact status glyphs and single marks in the pane and header.
- [x] Exercise keyboard, reconnect, lease and refusal scenarios in a test-only standalone controller next to the page.
- [x] Reveal the active session through folded ancestors when returning to the drawer.
- [x] Indent children beyond the conductor guide and centre the empty selection prompt without a card.
- [x] Restore the last visible share in page memory or open the only waiting session in observe mode.
- [x] Exercise changing roles and parent links with a live draft and keep stopped sessions closed.
- [x] Test live shell, step-up, language, site locks and workstation loss without a terminal toolbar on Remote.
- [x] Align the conductor with its guide and keep the phone conversation gutters in the approved reference.
- [x] Pass 453 targeted Remote tests and 12 bilingual browser comparisons with the two assembly archives.
- [x] Run 117 card cases against the shared shell including resync, held keys and all receipt orders.
- [x] Check 54 draft, composer and session tests against the Svelte shell.
- [x] Fence pending approvals across a replay even if both the revision and the handle repeat.
- [x] Enforce the guard again when controls return and present confirmed answers in the session language.
- [x] Prepare ordered fields and reject partial, mixed or invalid entries without enabling unsupported answers.
- [x] Update composer action labels immediately on a locale change.
- [x] Verify accessible status, selection and keyboard focus with the reference DS in 39 pane tests.
- [ ] Integrate the reviewed phone answers contract when approved. The answers team owns session, answers and i18n messages.
- [x] Keep the session API intact and bind live revision checks to each mounted conversation.
- [x] Classify both public primitives and cover local styles in 583 unit checks.
- [x] Check stale cards, read-only states, ordered choices and delivery on the Svelte surface.
- [x] Render ordered single-choice questions and one-time permissions. Fold only on confirmed delivery.
- [x] Guard new answer buttons from early taps, held keys and gestures started on another card.
- [x] Compile the verified pane archive with TypeScript template expressions intact.
- [x] Use typed reactive bindings and verify the banded DS candidate with svelte-check.
- [x] Validate live handles and cancel pending control acquisition on a revision change. Pass 29 feed tests.
- [x] Mount the typed session with ChatThread and ChatTimeline and dispose it on session change.
- [x] Show turns, tool results, exact arguments and user actions without editing read-only drafts.
- [x] Use one responsive composer with IME handling and read-only session metadata.
- [x] Follow the live end, page older turns and restore text anchors after Svelte layout.
- [x] Share the delivery state and connect session subscriptions to the shell render surface.
- [x] Verify the packed standalone pane against the exact DS pin and a single runtime.
- [x] Apply compact band spacing and test resizing, focus and search in portfolio-pane.dom.spec.ts.
- [x] Expose independent section state, focus, split storage, search and inactive filter.
- [x] Present compact tree rows, tool marks and measured activity with accessible names.
- [x] Merge the SHELL conversation contract and mount at 192c44b6ae.
- [x] Export typed pane and composer components and opt into compact message actions.
- [x] Share send, steer and stop buttons with ChatPanelShell.
- [x] Lot 0 — Read server limitations, freeze source references and verify C1.
- [x] Lot 2 — Share the pane, composer actions and compact message actions.
  - [x] Expose typed component entry points and verify export-surface.spec.ts.
  - [x] Check pane-activity, chat-panel-shell, composer-wired and message-actions DOM suites and candidate pack.
- [x] Lot 6 — Connect live and older messages, copying, draft reuse and send/interrupt.
  - [x] Check chat-thread, chat-composer, chat-drafts, chat-ui and ui-language.
  - [x] Recheck terminal-ui with the locked DOM and conversation-head session focus with SHELL.
- [x] Lot 7 — Show only qualified requests and confirmed answers.
  - [x] Check chat-answers-ui, chat-request and card interactions with pending and stale data.
  - [x] Declare pending requests before dependent shortcuts and align the fixture with the broker generation type.
  - [ ] Enable grouped responses only after the reviewed server decoder lands.
