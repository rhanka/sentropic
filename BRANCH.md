# Feature: Workstation conversation adapters

## Objective

- [x] Select conversation capture by the shared terminal's validated CLI host and keep the terminal available when capture cannot bind.
- [x] Preserve Claude's qualified transcript, live text, history and approval behavior through the registry.

## Scope / Guardrails

- [x] Use the existing workstation journal, wire schema, local consent and share handoff.
- [x] Work in `tmp/capture` on `feat/cluster-mesh-capture-adapters`.
- [x] Run automated checks through Make in a dedicated test environment with `ENV` passed last.
- [x] Use synthetic fixtures for capture checks.
- [x] Leave all changes uncommitted and other adapter lanes under their assigned ownership.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `.h2a/REPORT-PHONE-QUESTIONS.md`, `packages/cluster-mesh/tests/fixtures/ANSWER-EXAMPLES.json`, `packages/cluster-mesh/tests/integrations/phone-answers.spec.ts`
  - `packages/auth-hono/src/site-login/router.ts`, `packages/auth-hono/src/site-login/types.ts`, `packages/auth-hono/tests/site-login-logout.spec.ts`
  - `packages/auth-hono/README.md`, `packages/auth-hono/CHANGELOG.md`, `.h2a/REPORT-RESTRICTION-READ.md`
  - `packages/auth-hono/tests/site-login-step-up.spec.ts`, `packages/auth-hono/tests/site-login-postgres-revocation.spec.ts`, `packages/auth-hono/tests/site-login-package.spec.ts`, `.h2a/REPORT-AUTH-FIX0198.md`
  - `BRANCH.md`, `.h2a/REPORT-CORE.md`, `.h2a/REPORT-MERGE-MAIN.md`
  - `.h2a/REPORT-CAPTURE-FIX.md`, `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/assets/remote-capture/**`, `packages/cluster-mesh/tests/workstation/remote-capture/**`
  - `packages/cluster-mesh/src/workstation/conversation/**`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/capture-*.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/launch-*.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/conversation-consent.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/resume-shares.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/service.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/share-allowlist.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/up-native-effects.ts`
  - `packages/cluster-mesh/tests/workstation/conversation/**`
  - `packages/remote/src/ui/{chat/session.ts,catalogue/index.ts,i18n/messages.ts}` for capability status text
  - `packages/remote/tests/chat-ui.test.ts`
  - `packages/cluster-mesh/tests/workstation/auto-start.spec.ts`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`, `packages/cluster-mesh/tests/workstation/subpath-imports.spec.ts`, `packages/cluster-mesh/tests/remote/mixed-capture/**`
  - `packages/cluster-mesh/tests/remote/trunk-operational-inventory.spec.ts`, `packages/cluster-mesh/tests/remote/trunk-ownership-closure.spec.ts`
  - `package-lock.json`, `api/package-lock.json`, `packages/cluster-mesh/package.json`, `packages/remote/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`, `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`, `.h2a/REPORT-CAPTURE-FIX-2.md`
  - `packages/cluster-mesh/tests/workstation/auto-move.spec.ts`, `.h2a/REPORT-CAPTURE-CI2.md`, `.h2a/REPORT-CAPTURE-APACHE.md`
  - `.h2a/REPORT-CAPTURE-BINDING.md`, `.h2a/REPORT-CAPTURE-BINDING2.md`
  - `packages/cluster-mesh/assets/claude-live-text/hooks/register.js`, `packages/cluster-mesh/tests/workstation/auto-answers.spec.ts`
  - `.h2a/REPORT-CAPTURE-QUEUE.md`, `.h2a/REPORT-CAPTURE-HOOK.md`
  - `.h2a/REPORT-CAPTURE-TERMINAL.md`
  - `.h2a/REPORT-CAPTURE-AUTOANSWER.md`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/lease-deadline.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-input.ts`, `packages/cluster-mesh/tests/workstation/link-expiry.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/ANSWER-EXAMPLES-PHONE-V2.json`, `packages/cluster-mesh/tests/remote/sx.spec.ts`, `.h2a/REPORT-GRANT-END-3.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`, package manifests
- **Exception process**:
  - Record reason, impact and rollback in the feedback loop before expanding the scope.

## Feedback Loop

- [x] `BR1375-EX1` — Share lot: extend the listed remote-agent files and add the capture launcher and owner verifier. The local consent and native owner checks run before conversation reads or publication. Revert the Share lot together to restore the prior grant format.
- [x] `BR1375-EX2` — Integration lot: include cluster-mesh assets, package surfaces, versions, consumer fixture pins, locks and the Remote protocol text. Revert the package changes together to restore the 0.53.0 candidate.
- [x] `BR1375-EX3` — Launcher lots cover remote-agent launch modules, packaged observers, the named workstation specs and `.h2a/REPORT-LAUNCHER.md`. Revert the launcher lots together to restore the injected capture ports alone.
- [x] `BR1375-EX4` — `.github/workflows/ci.yml`: the two Node source checks stage `packages/cluster-mesh/assets`, which the launcher specs read. Impact: two copy lines. Rollback: revert them.
- [x] `BR1375-EX5` — Apply the 0.55.0 release exception to the feedbacks merge. Keep the contracts 0.3.4 requirement and admit feedbacks through the 0.55 release line. Restore main's 0.54.0 release metadata and module ranges together to roll back.
- [x] `BR1375-EX6` — Cover the capture review fixes in the launcher, consent and catalogue, with synthetic workstation specs and the public h2a handoff contract. Roll back the capture review changes together to restore the original launcher and serving behavior.
- [x] `BR1375-EX7` — Integrate the accounts release and reserve cluster-mesh 0.55.2 for capture. Align the candidate, catalog and lock metadata. Roll back the capture candidate version and its pins together.
- [x] `BR1375-EX8` — Address the four second-review blockers in the launcher and catalogue using synthetic regressions. Roll back the gate and launcher changes with their corresponding regressions.
- [x] `BR1375-EX9` — Include the automatic move fixture and CI report for the source job repair. The fixture supplies synthetic owner evidence to the conversation gate. Revert the CI fixture changes together to restore the previous tests.
- [x] `BR1375-EX10` — Merge the Apache-2.0 train, align the capture candidate pins at 0.55.2 and apply Apache-2.0 headers to new capture sources and tests. Revert the release metadata and pins together if the capture candidate is withdrawn.
- [x] `BR1375-EX11` — Bind reads and delivery to the approved source and revision across the integrated adapters. Include the third review report and synthetic races. Revert the binding changes and regressions together to roll back.
- [x] `BR1375-EX12` — Include the packaged Claude hook, automatic answer fixture and review 4 follow-up report. Bind local publications and Muse input before delivery. Revert both ends of the local protocols and their fixtures together to roll back.
- [x] `BR1375-EX13` — Include the review 5 queue report. Bind Claude preview and permission admission to the original grant. Revert the hook, its fixtures and the report together to roll back.
- [x] `BR1375-EX14` — Include the review 6 hook report. Record arrival, grant continuity, ambiguity and synthetic barrier coverage. Remove the report and this scope entry to roll back the documentation change.
- [x] `BR1375-EX15` — Include the review 7 terminal report. Record callback timing and receipt coverage. Remove the report and this scope entry to roll back the documentation change.
- [x] `BR1375-EX16` — Include the automatic-answer CI report. Record the fixture race and validation. Remove the report and this scope entry to roll back the documentation change.

- [x] Adapter folders for Codex, Gemini, Antigravity, Vibe, Muse and OpenCode belong to the parallel lanes.
- [ ] Qualify new CLI versions with installed evidence before advertising installed structured capture.

## AI Flaky tests

- [x] Synthetic fixtures only. Any failing regression stays visible in the core report.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Use one integrated worktree and one test cycle for this merge.

## UAT Management (in orchestration context)

- [ ] Perform UAT on the integrated branch at the commit under qualification.

## Plan / Todo (lot-based)

- [ ] **Auth-hono 0.19.8 — Restriction-only session reads**
  - [x] Add and document restriction-only reads on `feat/auth-hono-revocation-store`.
  - [x] Add outage, deadline, revocation, expiry and invalid-cookie coverage in `site-login-logout.spec.ts`.
  - [ ] Run the auth-hono suite in CI and refresh fixture integrity pins after CI computes the digest.
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch with the harness branch check and read the workstation contract.
- [x] **Lot 1 — Capture and projection**
  - [x] Export the contract first, register the lane entrypoints and route Claude through its adapter.
  - [x] Pass the authorised catalogue host and terminal owner to capture. Screen the summary and send an explicit capability reason when unavailable.
  - [x] Exercise registry, authority and projection in `adapters.spec.ts`, and Claude in `claude-session.spec.ts`, `stream.spec.ts`, `waiting.spec.ts`, `history.spec.ts`, `older-pages.spec.ts`, `pane-cost.spec.ts`, `credit.spec.ts` and `terminal-gate.spec.ts`.
  - [x] Exercise the unavailable message, badge and retained terminal in `packages/remote/tests/chat-ui.test.ts`.
- [ ] **Lot 2 — Final validation**
  - [x] Verify workstation link integration in `link.spec.ts`, `catalogue-recovery.spec.ts` and `withdrawal.spec.ts`.
  - [x] Integrate main's feedbacks and Remote chat-ui changes with the 0.55.0 capture adapters.
  - [x] Pass the focused cluster-mesh typecheck, `tests/modules/registry.spec.ts` and `tests/workstation/package-surface.spec.ts`.
  - [x] Pass the Remote chat-ui check and the isolated workstation conversation rerun. Record the feedbacks results in `.h2a/REPORT-MERGE-MAIN.md`.
  - [ ] Open two different CLI shares, check their badges and feeds, and verify an unbound share still reaches its own terminal.
- [ ] **Lot 3 — Capture review**
  - [x] Cover consent and catalogue serving in `remote-capture/launcher.spec.ts`.
  - [x] Cover witness lifetime, producer authorization, unrelated hooks and oversized Muse events in `remote-capture/launch-selection.spec.ts`.
  - [x] Run cluster-mesh typecheck and the focused workstation specs in `ENV=test-capture-rework`.
  - [x] Document the h2a launcher contract and record deferred product choices in `.h2a/REPORT-CAPTURE-FIX.md`.
- [ ] **Lot 4 — Second capture review**
  - [x] Resolve the main merge and align the capture candidate at 0.55.2.
  - [x] Add regressions in `conversation/catalogue-recovery.spec.ts` for a missed Claude inventory poll and in `remote-capture/launcher.spec.ts` for grant renewal.
  - [x] Exercise the pinned finished summary in `conversation/pane.spec.ts`.
  - [x] Add regressions in `remote-capture/launch-selection.spec.ts` for in-flight renewal, witness overload and oversized unrelated Muse hooks.
  - [x] Run cluster-mesh typecheck and focused specs in `ENV=test-capture-fix-2`.
- [x] **Lot 5 — Source and grant binding**
  - [x] Bind live, history, summary and cached content to the authorized source at read and handoff.
  - [x] Fence Muse witness admission and publication across first consent and renewal.
  - [x] Exercise synthetic source and replay races in `conversation/catalogue-recovery.spec.ts`, `conversation/pane.spec.ts`, `conversation/adapters.spec.ts`, `conversation/transcript.spec.ts` and `conversation/vibe-capture.spec.ts`.
  - [x] Exercise queued and running witnesses, leases, summaries and wire delivery in `remote-capture/launch-selection.spec.ts` and `remote-capture/launcher.spec.ts`.
  - [x] Run cluster-mesh typecheck and both workstation suites in `ENV=test-capture-binding`. Record results in `.h2a/REPORT-CAPTURE-BINDING.md`.
- [x] **Lot 6 — Observer source and grant binding**
  - [x] Preserve provisional Claude text and bind previews, permission details and replies to the producer, transcript and grant.
  - [x] Admit Muse before reading observer input and trace the remaining witness producers.
  - [x] Cover same-session copies, missing evidence, renewal and delayed stdin in the synthetic conversation and remote-capture suites.
  - [x] Check types and run both suites in `ENV=test-capture-binding2`. Record results in `.h2a/REPORT-CAPTURE-BINDING2.md`.

## Phone question answers

- [x] Verify the worktree branch and base and confirm Claude Code's documented answer format.
- [x] Validate ordered question answers on the workstation and in the plugin.
- [x] Record the site route and request parser changes in the branch report.
- [x] Run the cluster-mesh typecheck and three scoped fake-only specs.
- [ ] Bump the cluster-mesh package version before release.
- [x] Enforce the phone grant deadline in the Claude hook and require confirmation for an applied receipt.
- [x] Add synthetic coverage for malformed grants, expiry at the take and expiry during the rename.
- [x] Publish a local deadline from the remaining lease authority and retain claimed answers through confirmation.
- [x] Cover clock offsets, delayed confirmation, abandoned claims and the published v1 format.
- [x] Refresh the live authority clock on renewal and retract unclaimed answers when their local budget expires.
- [x] Run the grant-end regression suites.
