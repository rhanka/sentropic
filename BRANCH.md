# Fix: comments on every published page

## Objective
- [ ] Let an authorized reader always start a comment on the whole page, keep a draft until it is sent, and find every saved comment again.

## Scope / Guardrails
- [x] Change the Pages reader only. No server API, database, access rule, screen, translation or package.
- [x] An exact place inside a foreign or closed frame cannot be guaranteed. The reader offers the whole page there.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/pages/core/src/review/selection-pin.ts`
  - [x] `packages/pages/shell/svelte/src/**`
  - [x] `packages/pages/tests/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] None.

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
  - [x] B1: the receipt shortcut relists until a listing has succeeded, so a comment posted after a failed listing stays discoverable.
  - [x] B2: the touch-send recovery covers the reply composer, not only new-thread drafts.
  - [x] B3: a frame inserted after the tool is armed gets pointer routing until the tool stops; selection bundle pin updated.
  - [x] O2: a first comment by an unlabelled reader falls back to the listing for the right name.
  - [x] O1: receipt checks pin sequence, previous hash, hash type and body codec, with a listing/commit race test.
  - [x] O8: a whole-page comment keeps its pin after a republish (release version equality dropped).
  - [ ] Independent review by another model family.
  - [ ] Merge with every GitHub check green.
