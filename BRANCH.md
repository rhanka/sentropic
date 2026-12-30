# Feature: Remote chat attachments, with the limits and suspension of cluster-mesh 0.57.0

## Objective
- [x] Deliver the workstation, site and conversation page attachment contract.

## Scope / Guardrails
- [x] Work in `tmp/remote-attach` on `feat/remote-attach-workstation` from `52a9e8adea`.
- [x] Use isolated host tests and select the installed harness scope target with `ENV=test-ci10-b`.
- [x] Leave the live trial and integration to the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`, `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (0.57.0)
  - [x] `packages/remote/equivalence.json`, `packages/remote/package*.json`, `packages/remote/src/ui/ds/{contract,reading}.ts`, `packages/remote/tests/**` (Markdown)
  - [x] `packages/cluster-mesh/src/trunk/index.ts`
  - [x] `packages/cluster-mesh/src/trunk/session-*.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/claude-turns.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/index.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/session-file-text.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/wire-screen.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/file-*.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/service.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-*.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/trunk-client.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/types.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/up-native-effects.ts`
  - [x] `packages/cluster-mesh/tests/workstation/conversation/session-file-proof.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/remote-agent/session-files-*.ts`
  - [x] `packages/auth-ui/tests/**` (inherited merge)
  - [x] `packages/pages/**` (inherited merge)
  - [x] `apps/instance/deploy/OPERATOR.md` (inherited merge)
  - [x] `apps/instance/uses/pages.ts` (inherited merge)
  - [x] `apps/joint/src/config.ts` (inherited merge)
  - [x] `.github/workflows/ci.yml`
  - [x] `packages/remote/src/broker/**`
  - [x] `packages/remote/src/audit/broker.ts`
  - [x] `packages/remote/src/chat/**`
  - [x] `packages/remote/src/main.ts`
  - [x] `packages/remote/src/server/**`
  - [x] `packages/remote/src/ui/**`
  - [x] `packages/remote/tests/**`
  - [x] `packages/remote/equivalence.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `tmp/conductor-perf/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/cluster-mesh/package.json`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop

- [x] Defer the release entry to the workstation handoff when the package changelog has no Unreleased heading.
- [ ] Qualify the provisional attachment types in the permitted tool sessions during B0.
- [x] `BR1414-EX1`: `packages/pages/server/router.ts`, `packages/pages/server/app.ts`; reason: the follow address and its wiring (counter, service, comments option) live there; impact: routing and construction only, no other route changes; rollback: revert the wiring lines.
- [x] `BR1414-EX2`: `packages/pages/docs/mcp.md`; reason: the document of the tools must name `waiting` and the follow tool; impact: text only; rollback: revert.
- [x] `BR1414-EX3`: `packages/pages/deploy/v1/k8s/base/ingress.yaml`; reason: the follow address is public on the site host like `api/comments`, which the same rule already lists; impact: one `api/follow` alternative in that rule only, overlays replace the host argument unchanged; rollback: remove the alternative.
- [x] `BR1414-EX4`: `packages/pages/shell/svelte/src/**`; reason: the reader shows who listens and the stop (screens S6); impact: one line under the panel title and one repeated question; rollback: revert the shell commits.
- [x] `BR1414-EX5`: `apps/joint/src/config.ts`, `apps/instance/uses/pages.ts`; reason: the operator must be able to set `PAGES_FOLLOW_SENDING`; impact: one accepted name in each list; rollback: remove it.
- [x] `BR1414-EX6`: `packages/pages/Makefile`, `.github/workflows/ci.yml`; reason: the `comment-follow-screenshots` artifact of the database gate, as for public access; impact: opt-in `PAGES_FOLLOW_SCREENSHOTS=1` only; rollback: remove the two blocks and the upload step.
- [x] `BR1414-EX7`: `packages/remote/tests/repository/ci-workflow.repo-test.ts`; reason: the pipeline contract test compares the whole `test-pages-db` command, which now carries `PAGES_FOLLOW_SCREENSHOTS=1` (EX6); impact: one expected command string only; rollback: remove the variable from the workflow and this line together.
- [x] `BR1414-EX8`: `packages/remote/src/ui/chat/**`, `packages/remote/tests/browser-gate/**`; reason: the Design System points on the Remote question card ship in the same image; impact: spacing, alignment and button width only; rollback: revert the merge of `fix/remote-bar-look`.
- [x] `BR1414-EX9`: `.github/workflows/ci.yml`; reason: `ci-capacity-receipts` waited for a runner in a cancelled run and held the next one; impact: no receipt for a cancelled run; rollback: remove the `!cancelled()` condition.
- [x] `BR1414-EX10`: `apps/instance/deploy/OPERATOR.md`; reason: the operator must know the exact value and the rollback of `PAGES_FOLLOW_SENDING`; impact: text only; rollback: revert.
- [x] BR057-EX1: the PostgreSQL lane of the CI also runs `tests/security-`. Reason: the limits and strikes must be proved on real PostgreSQL. Impact: one more scope in an existing lane. Rollback: remove the line.

## AI Flaky tests

- [x] Use synthetic sessions and files for offline verification.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** (one workstation lane for conductor integration).

## UAT Management (in orchestration context)

- [ ] Qualify a picture and a PDF from the phone in Claude and Codex after the site and page lots land.

## Plan / Todo (lot-based)
- [ ] **0.57.0**: publish limits, suspension, publish client and attachments together (`feat/cluster-mesh-security` merged; its lots are done).
- [x] Markdown of the assistant shown in the Remote conversation, bounded and plain text when a section costs too much.

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read repository rules, the attachment contract and the branch template. Verify the branch with harness.
- [x] **Lot 1 — Wire and storage**
  - [x] Define and validate file and options records in `src/trunk/session-files.ts` and `src/trunk/session-options.ts`.
  - [x] Identify supported formats without decoding images or unpacking Office files.
  - [x] Anchor storage and cleanup in private runtime directories.
  - [x] Admit bounded uploads and validate their bytes before keeping them.
  - [x] Stream pieces into private directories, identify formats and apply limits and retention.
- [x] **Lot 2 — Workstation conversation**
  - [x] Gate uploads and options on the conversation and its control lease.
  - [x] Build the attached message, protect retries and project transcript proof.
  - [x] Define the tool policy, terminal line and public transcript text.
  - [x] Integrate attachment references and retries into the native input and acknowledgement path.
  - [x] Route attachment extensions through the open conversation and its outbound record filter.
  - [x] Recheck attachment availability at dispatch and clean ended shares across agent restarts.
  - [x] Settle completed uploads once and discard pieces already in flight on an idempotent replay.
  - [x] Require memory-backed storage and recheck available space before keeping a file.
- [x] **Lot 3 — Focused verification and handoff**
  - [x] Verify ordering, digests, private storage, quotas and attachment identity in `session-files-store.spec.ts`.
  - [x] Verify file headers, expiry, interrupted uploads and restart cleanup in `session-files-cleanup.spec.ts`.
  - [x] Verify typed lines, retries and control loss in `session-files-input.spec.ts`.
  - [x] Verify conversation options and transcript projection in `session-file-proof.spec.ts`.
  - [x] Verify the production encoder path, idempotent replay and lost control in `session-files-link.spec.ts`.
  - [x] Pass the five attachment specs and the existing `link.spec.ts`, `terminal-gate.spec.ts` and `masking-wire.spec.ts` regressions.
  - [x] Record the site handoff, evidence and live checks in `ATTACH-B1.md`.
- [x] **Integration** — Merge the local Pages comments and composer baseline.
- [x] **B2 — Site**
  - [x] Carry the options announcement to the conversation feed.
  - [x] Stream the upload under the message authorization and control lease.
    - [x] Implement bounded piece streaming and cancellation.
    - [x] Bind uploads to one live controller, offer and session.
  - [x] Pass ordered attachment identifiers on the existing message path.
  - [x] Exercise route, transport and message limits with synthetic requests.
- [ ] **B3 — Conversation page**
  - [x] Add file selection, preparation and session drafts to the composer.
    - [x] Prepare browser-safe images and retain files in the session draft.
    - [x] Keep file selection and refusal state with the current draft.
  - [x] Upload on Send and preserve the draft and identifiers across retries.
    - [x] Read offers on the existing stream and keep identifiers on the first input record.
    - [x] Take control before uploading and retain the ordered receipts for same-epoch retries.
  - [x] Match the conversation echo and render file receipts.
    - [x] Match ordered names and recover attachment labels from the transcript.
  - [x] Add browser gate coverage for both widths and themes.
  - [x] Verify attachment-only messages, refusal recovery and same-epoch retry without a browser.
  - [x] Compile the changed components with the pinned Svelte compiler.
  - [x] Verify the localization and relocation checks.
  - [ ] Run the browser gate and capture screenshots at 390 and 1440 pixels in light and dark.
- [x] **Attachment review**
  - [x] Scope the upload deadline to outstanding pieces and preserve a settled receipt.
  - [x] Return a retryable refusal for unexpected storage errors and verify that an invalid storage root leaves its target untouched.
  - [x] Verify that replay carries the same text for a real file send and a matching typed suffix, preserving reload labels.
  - [x] Keep independently editable type lists in one tool table and exercise the composer without an offer.
- [x] **Integration** — Merge the Pages follow head at `59eddb3b83` and retain both branch scopes.
