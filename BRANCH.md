# Fix: comments on every published page

## Objective
- [ ] Let an authorized reader always start a comment on the whole page, keep a draft until it is sent, and find every saved comment again.

## Scope / Guardrails
- [x] Change the Pages reader only. No server API, database, access rule, screen, translation or package.
- [x] An exact place inside a foreign or closed frame cannot be guaranteed. The reader offers the whole page there.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/pages/core/src/review/selection-pin.ts`
  - [x] `packages/pages/core/src/ports/pages.ts` (Lot 2: gate principal)
  - [x] `packages/pages/server/router.ts` (Lot 2: legacy gate principal)
  - [x] `packages/pages/server/v1/reader.ts` (Lot 2: gate principal)
  - [x] `packages/pages/shell/svelte/src/**`
  - [x] `packages/pages/tests/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `BR-COMMENTS-EX1`: `packages/remote/deploy/k8s/db/**`, `deploy/k8s/base/70-pgbackup-cronjob.yaml`, `deploy/k8s/README.md`; reason: owner request 28/12, nightly backups move to 04:00 and 03:45 Toronto time; impact: schedule and its text only, names stay in UTC and retention counts files; rollback: revert the commit.
  - [x] `BR-COMMENTS-EX2`: `apps/instance/examples/preproduction.json`, `apps/instance/products.test.ts`; reason: owner request 28/12, open the file upload page on preproduction; impact: preproduction only, production unchanged; rollback: remove the option.

## Feedback Loop
- [x] A tap on Publish could keep the text without a send or a warning.
- [x] The whole-page pin was missing when the page starts with a JSON script.
- [x] Partial selections came back off centre, and very long pages lost their places.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [ ] Design system session replays its 34 cases at both widths before the merge.
- [ ] Repeat the comment trial on preproduction with the built image.

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Reader correction**
  - [x] Keep the release pin and its size in the reader, and centre partial selections.
  - [x] Keep the choice and the draft across a remount, and signal every refused pick.
  - [x] Send once on a complete touch, and use the server's receipt without a new listing.
  - [x] B1: a comment posted after a failed listing stays visible from its receipt row.
  - [x] B2: the touch-send recovery covers the reply composer, not only new-thread drafts.
  - [x] B3: a frame inserted after the tool is armed gets pointer routing until the tool stops; selection bundle pin updated.
  - [x] O2: a first comment by an unlabelled reader is shown at once under the name « Vous ».
  - [x] O1: receipt checks pin sequence, previous hash, hash type and body codec, with a listing/commit race test.
  - [x] O8: a whole-page comment keeps its pin after a republish (release version equality dropped).
  - [x] Review round 2: after a failed listing, a new comment asks for a listing again; an uncertain write and a mid-send release change relist too.
  - [x] Review round 2: the back button is disabled while a reply is being sent.
  - [x] Review round 2: the capture observer uses the browser's original MutationObserver; selection digest updated.
  - [x] Review round 2: tests/reader-write.test.ts (source regex) replaced by browser cases in tests/any-page-fallback.test.ts.
  - [ ] Independent review by another model family.
  - [ ] Merge with every GitHub check green.
- [ ] **Lot 2 — Drafts review fixes (findings 1–4, 6–8)**
  - [x] Keep the draft store, parked draft, orphan draft and focus key in `Reader.svelte`; stash the pick at release change.
  - [x] Count sends in the Reader (`writing`); defer a release change and pin taps while a send is in flight.
  - [x] Return `principal` from the reader gate (v1 and legacy); drop every kept text when the signer changes.
  - [x] Closing a block dialog no longer reopens it; a closed text or drawing is offered in the panel (neutral sentence, FR/EN).
  - [x] Watch the parked block anchor too, so a block past the 96-block survey limit is not declared gone.
  - [x] Route frames in shadow roots at arming; a moved frame keeps the pointer-events value recorded before our correction.
  - [x] Keep reply retry ids across a version in the Reader; clear kept comments when only the comments access is refused.
  - [x] Single-attempt focus restore on the keyed field; the panel never steals focus from another field or dialog.
  - [x] Tests: `reader-drafts.test.ts` typed on `ReviewAnchor`; browser cases for closing with text, pin tap during a send, another signer, 100 blocks, whole-page draft, moved frame, click-through restored, comments-only refusal, focus guard.
  - [ ] Refresh the selection digest pin from a `make build-pages` run (must come from a build; not done in this round).
  - [ ] Lot gate: typecheck, lint and the scoped browser tests on `ENV=test-*` (not run in this round).
