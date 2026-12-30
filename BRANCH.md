# Fix: Remote chat bar and delivery status

## Objective
- [x] Restore the approved chat bar and attach delivery feedback to each message in the thread.

## Scope / Guardrails
- [x] Work in `tmp/remote-bar` on `fix/remote-chat-bar` from `fix/remote-chat-look`.
- [x] Apply the Design System follow-up in `tmp/remote-bar-look` on `fix/remote-bar-look` from `52a9e8adea`.
- [x] Limit Lot 11 to Remote chat presentation and the existing browser gate and its fixtures.
- [x] Use the existing page state and the GitHub browser gate.
- [x] Leave the live trial and integration to the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/cluster-mesh/src/security/public-reads.ts`
  - [x] `packages/cluster-mesh/src/security/read-policy.ts`
  - [x] `packages/cluster-mesh/tests/security-public-reads.spec.ts`
  - [x] `apps/instance/host.ts`
  - [x] `apps/instance/read-log.ts`
  - [x] `apps/instance/read-log.test.ts`
  - [x] `apps/instance/relay.ts`
  - [x] `apps/instance/relay.test.ts`
  - [x] `packages/pages/server/app.ts`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/server/v1/public-pages.ts`
  - [x] `packages/pages/tests/pages-domain-router.test.ts`
  - [x] `packages/pages/tests/public-pages.test.ts`
  - [x] `apps/instance/public-reads.ts`
  - [x] `apps/instance/public-reads.test.ts`
  - [x] `apps/instance/uses/pages.ts`
  - [x] `apps/instance/deploy/render.mjs`
  - [x] `apps/instance/deploy/render.test.mjs`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.v1.json`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.preprod.yaml`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.prod.yaml`
  - [x] `apps/instance/deploy/files/preprod/installation.conf`
  - [x] `apps/instance/deploy/files/prod/installation.conf`
  - [x] `apps/instance/deploy/OPERATOR.md`
  - [x] `BRANCH.md`
  - [x] `packages/remote/src/ui/chat/**`
  - [x] `packages/remote/src/ui/ds/contract.ts`
  - [x] `packages/remote/src/ui/i18n/messages.ts`
  - [x] `packages/remote/tests/browser-gate/**`
  - [x] `packages/remote/**`
  - [x] `packages/cluster-mesh/**` (version 0.56.1: answer Claude questions from the page)
  - [x] `package-lock.json`, `api/package-lock.json`
  - [x] `scripts/ci/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
  - [x] `packages/pages/Makefile`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] BR3012b-EX1 allows `.github/workflows/ci.yml` to upload the synthetic composer captures from the existing Remote browser job. Rollback removes only the upload step.
- [x] BR3012b-EX2 allows `.github/workflows/ci.yml` and `packages/pages/Makefile` to enforce exact skip counts in the two Pages database jobs. Rollback removes the shard overrides and restores the full-suite check.
- [x] BR-SEC-EX2 covers the listed paths for the public content gate, two-tier policy and private-file log format. Roll back the image, policy and route together.

## AI Flaky tests
- [x] Browser fixtures use synthetic data and require no AI provider.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (the conductor integrates the lane).

## UAT Management (in orchestration context)
- [ ] Compare GitHub captures of the integrated bar against the approved reference.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Read lane rules, owner wording and the reference. Verify the worktree with harness.
- [x] **Lot 1 — Delivery feedback**
  - [x] Record each send attempt independently of the active draft and stop command.
  - [x] Project local and confirmed messages into the thread with their own status lines.
  - [x] Track the outcome and recovery with the corresponding text in the thread.
- [x] **Lot 2 — Composer**
  - [x] Match the approved row, preserve the newer typography and keep field notices in the field.
- [x] **Lot 2b — One delivery with the neighbour branches**
  - [x] Show a Claude question with its options, and answer one to four questions when the workstation offers it.
  - [x] Say « Réponds sur ton poste. » when it can only be answered there.
  - [x] Take the split of the Pages database suite (`scripts/ci/**`, same tests, same limit).
- [ ] **Lot 3 — GitHub browser gate**
  - [x] Cover pending, confirmed, refused, unknown and consecutive sends with the browser fixtures.
  - [x] Verify static syntax, Svelte compilation and the workflow upload configuration.
  - [x] Update delivery and layout assertions in the existing browser gate.
  - [x] Capture the bar at 390 and 1440 px in light and dark.
  - [ ] Confirm GitHub results after integration.
- [x] **Lot 4 — PR 1443 review**
  - [x] Keep identical sends independent when their echoes arrive late.
  - [x] Reconcile acknowledged messages after reconnect.
  - [x] Clear the workstation instruction after recovery.
  - [x] Keep an in-flight answer disabled until resolution.
  - [x] Show questions in mixed turns.
  - [x] Keep matched deliveries within the transcript.
  - [x] Check the exact skips in each Pages shard.
- [x] **Lot 5 — PR 1443 second review**
  - [x] Use keyed terminal echoes in fixtures and assert both scoped PostgreSQL jobs.
  - [x] Read composer field descriptions, stop notices and per-message delivery labels from their rendered locations.
  - [x] Assert the field description during history loading and a disconnected workstation.
  - [x] Select the send and stop actions independently of the model and effort settings.
  - [x] Keep checked attempts unconfirmed when matching text appears without a receipt.
  - [x] Place confirmed retries once in the transcript while retaining older unconfirmed attempts.
  - [x] Suppress duplicate instructions when a question call has a card.
  - [x] Keep only the receipt when a submitted question expires or a newer turn starts.
  - [x] Keep live first-message receipts and typed echoes during the initial reading.
  - [x] Record direct echo matches before their transcript turns can be evicted.
- [ ] **Lot 7 — Public reads regulated by cluster-mesh**
  - [x] Bound public Pages reads per page and for the site before the relay.
  - [x] Write one access line per public read, and per private file at nginx.
  - [x] Render the same policy in both tiers.
  - [ ] Confirm GitHub results and the preproduction check.
- [x] **Lot 6 — PR 1443 final review**
  - [x] Exclude delayed history from typed receipts after the composer opens.
  - [x] Preserve a replacement draft when a send receives its acknowledgement.
  - [x] End a refused question at expiry during a cut.
  - [x] Assert the delayed echo against the attempt with recovery controls.
  - [x] Assert the scroll on the Send tap before control arrives.
  - [x] Attach an early Claude terminal echo when its send is confirmed.
- [x] **Lot 7 — PR 1443 browser gate**
  - [x] Keep the refused message recoverable from its own action after the pending label changes.
  - [x] Give Send and Stop native 44 px touch areas and check the corners and the approved artwork.
  - [x] Center the compact field, assert the fallback row heights and match the approved model caption.
  - [x] Read the visible conversation status after a general stop.
- [x] **Lot 8 — PR 1443 question card review**
  - [x] Give the composer distinct instructions for questions and requests in French and English.
  - [x] Reserve checkboxes for multiple choices and keep an existing written answer visible when a choice is made.
  - [x] Restore the tool line when the workstation question card leaves the thread.
  - [x] Omit model and effort labels when their current values are unknown.
  - [x] Match message typography and spacing in answerable questions, and stack the actions on phones.
  - [x] Give workstation question labels, prompts and descriptions their own typography and divide successive questions.
  - [x] Update the 390 and 1440 px browser checks and capture cases in French and English.
- [x] **Lot 9 — PR 1443 final holds**
  - [x] Preserve a replacement draft and active composition when a delivery receipt arrives.
  - [x] Add a browser gate case for a single paste over the pending text.
  - [x] Attach the transcript echo to an identical resend when its own receipt confirms delivery.
  - [x] Use the submitted answer's delivery status while its question remains visible.
- [x] **Lot 10 — PR 1443 button review**
  - [x] Put Confirm and Cancel in one equal-width row on question cards and retain the tool permission choices.
  - [x] Use action titles and simple buttons for Remote disconnect, session stop, terminal paste and workstation enrollment.
  - [x] Require confirmation before clearing a draft and focus Cancel first.
- [x] **Lot 11 — Design System question card and title**
  - [x] Center the question actions at natural width and split the row evenly below 600 px, with 44 px targets.
  - [x] Set the question gaps, stack the field label above the prompt and align the choice controls with the first line.
  - [x] Size the title status circles to 8 px and use a Claude model in the captures.
  - [x] Update the browser measurements for 390 and 1440 px in French and English.
