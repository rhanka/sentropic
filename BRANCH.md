# Feature: Comments on any published page

## Objective
- [x] Let readers comment on every published page, whatever tool produced it.

## Scope / Guardrails
- [x] Keep the page encoding, the page policy and the author scripts unchanged.
- [x] Never publish an npm package or change a deployment file in this branch.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/pages/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] BR-NOON-EX1. Joins the memory limits test (#1401: `Makefile`, `ci.yml`, `scripts/instance`) and updates the expected page in three image tests. The refused uploads fix (#1403) was joined, then taken out: its review found a crash. Rollback: revert the merge commit.
- [x] Finding 1. The deferred server let an earlier listener receive the selection port. The joint server at 8ccf28a026 includes the synchronous scripts from 5611f3f5ee.
- [x] Finding 2. The conductor applies the 50 ms limit to our handlers, timers and idle slices. At 4× CPU slowdown they peaked at 28.3, 39.7 and 16.5 ms respectively. Browser layout and paint on 5 MB documents can take longer and are accepted.
- [x] PR 1398, pages-joint. On 5 MB pages the listing waited for frame load or a four-second failure. Start it on authorized activation, keep unverified anchors pending and reserve the pin gutter before opening the phone sheet.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — The reader tool branch is merged here once final.

## UAT Management (in orchestration context)
- [ ] Comment on a page made outside the design system, on phone and desktop, in preproduction.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Server**
  - [x] Place both reader scripts first in every page.
  - [x] Serve them compressed and without waiting for the database.
  - [x] Pass an independent review.
- [ ] **Lot 2 — Reader tool**
  - [ ] Merge the final reader tool branch.
  - [x] Prove selection and comments on varied and very long pages with the real server. Cover 96 gestures on 12 fixtures and 48 on dense prose, tables and nested pages.
  - [x] Keep whole-page posting available on a stalled frame and hide unresolved pins until the survey is complete.
  - [x] Finding 4. Preserve the whole-page draft, focus, caret and target through a late bind. Exercise all four tools before posting once to `:scope` in any-page-fallback.test.ts.
  - [x] Finding 3. Capture observers, scheduling and measurement methods before author scripts. Verify pin removal on changed text even with a reused ID, then restoration in any-page-rewrite.test.ts. Same-realm code can still change the DOM, replace other APIs or block the event loop.
  - [x] Finding 5. Cap local climbs at 256 levels and 8,192 visits, including sibling ordinals. Reject the 5,000-wrapper pick and accept the next shallow one in any-page-dense.test.ts. Check wide paths in review-selection.test.ts.
  - [x] Finding 6. Keep the toolbar status available in French and English after the notice is dismissed. Verify both languages in any-page-fallback.test.ts.
  - [x] Finding 1. Verify that the author listener receives no selection port in any-page-messages.test.ts. Pass all 16 mouse and touch gestures on intercept and strict pages in any-page.test.ts.
  - [x] Post a whole-page comment at 390 px before load or the failure notice in any-page-fallback.test.ts. Exercise opening before the count arrives in artifact-frame.test.ts.
  - [x] Separate frame readiness and restored geometry from dense gestures in fixtures/any-page/gestures.ts. Keep the first survey blocked until posting and each gesture limited to 1,800 ms.
  - [x] Joined 4. Replay 46 actual Chromium picks from f94acc539f in artifact-frame.test.ts. Recover all 45 main matches and the merged-cell case. Keep changed text unpinned in any-page-rewrite.test.ts.
  - [x] Joined 5. Skip empty and disconnected siblings individually during tracking and refresh. Verify the surviving marker moves with its paragraph in any-page-rewrite.test.ts.
  - [x] Joined 1 and 6. Capture the parent, clock, abort controller, event methods and timers at startup. Test parent replacement and touch input with instrumented browser functions in any-page-messages.test.ts.
  - [x] Joined 3. Serialize bounded own fields without inherited hooks, and bind the mapping and encoding functions. Cover all four modes and saved marker tracking in any-page-messages.test.ts.
  - [x] Joined minor 1. Cap both word hit testing and preview painting at 256 levels. Exercise level 257 in review-selection.test.ts.
  - [x] Joined minor 2. Keep the hidden toolbar announcement at 1 by 1 CSS pixel at both 390 and 1440 px in any-page-fallback.test.ts.
  - [x] Joined verification. Type the synthetic DOM root in review-selection.test.ts. Pass svelte-check and all 23 dense checks at normal speed and 6× slowdown, including the 5 MB cases. The blocking selection script transfers in 11,725 bytes Brotli and 12,872 bytes gzip.
  - [x] Replay the 83 large composite labels, 24 cell and header gestures, and six path boundaries captured at f94acc539f. The first replay at 899a22c360 lost 87 markers.
  - [x] Exercise both tiers, body cells and columns around 32 rows and 128 cells, 254–257 cells for each drawing gesture, and every supported path length above 740.
  - [x] Share compaction between candidate collection and final matching. Recover all 28 old paths at lengths 741 through 768 while preserving structural checks.
  - [x] Prioritize paths and semantic matches across every batch. Keep duplicate evidence after 256 cells and in 5,000-row tables. Check the late candidates in review-selection.test.ts.
  - [x] Use indexed access for message copying, geometry, watches and mutations. Exercise all four modes and an observed DOM change in any-page-messages.test.ts.
  - [x] Build the logical span grid in slices and retain every tier for cells, columns and headers above the local row and cell limits. Reuse it for deferred measurements.
  - [x] Separate portable selections before the block agent's first watch. Confirm whole-page and design system pins with the companion delayed, held before measurement, or missing.
  - [x] Check label size in slices before reading native rendered text through the original snapshot range. Bound large-page sampling to the saved prefix. Capture HTMLElement, honor blank accessible labels and test direct text beyond 32 nodes and 256 characters.
  - [x] Exercise 95–97, 1,023–1,025 and 199,999–200,001 descriptors, 255–257 levels and 8,191–8,193 visits in review-selection.test.ts. Reject incomplete surveys.
  - [x] Continue in slices through hidden children and leading whitespace, replay twelve original anchors and skip slot allocation for plain tables.
  - [x] Reproduce thirteen additional misses with real picks on transformed labels, empty block prefixes and deferred wide paths.
  - [x] Use the original visible-content budget for native labels. Complete deferred measurements in cancellable survey slices before publishing any geometry.
  - [x] Replay the six grouped columns across 127–129 siblings. Compare the parent table path even when a stable ID shortens the cell path. Verify 999–1,001 matching paths.
  - [x] Verify 293 original picks, including all 280 positions resolved by main. Pass 672 tests across 77 Pages files, Svelte check and 23 dense checks at each speed. The served selection tool is 12,080 bytes Brotli, up 355 bytes from 899a22c360.
  - [x] Skip invalid references before assigning survey indices and when measuring deferred items. Recover six lost pins among fourteen f94acc539f cases with unrelated neighbours in artifact-frame.test.ts.
  - [x] Use the survey grid or complete the same span calculation on a committed pick. Match the original headers, post and reload 25 selections across row 33, cell 129, merged rows and columns, row headers and a tall header in any-page-dense.test.ts.
  - [x] Use the same table lookup for placing pins and centring columns. In artifact-frame.test.ts check the slot and click each saved pin, including paths under 129 siblings and table paths of 741 and 768 characters.
  - [x] Keep the accessible name of SVG images ahead of their descendant text, with and without an ID. Both original sales chart pins return in artifact-frame.test.ts.
  - [x] Sweep finding. Finish the rendered label across bounded input slices before committing a selection. In any-page-dense.test.ts retain the transformed word after 8,191–8,193 hidden children, even with the idle survey held.
  - [x] Offer the existing whole-page composer beside retry advice after invalid, limited or empty picks. In any-page-fallback.test.ts check explicit keyboard and touch activation, draft retention, posting to `:scope` and a successful retry in both languages at 390 and 1440 px.
  - [ ] Pass an independent review of the joined branch.

## Follow-up
- [ ] Pages reader and agent. The indexed message loops remove the reviewed array calls. Other shared JavaScript prototypes and DOM methods remain replaceable by the publication, which may still affect capture or tracking. Address isolation with the pre-load document replacement follow-up.
- [ ] Joined 2 (Pages reader and agent). Before the first frame load, `document.open()` can remove both startup listeners. An ordinary rewrite leaves the document readable with whole-page comments only after the retry. A replacement page that answers the handshake can receive both ports, open a selection draft without input and infer matches from tracked indices. It cannot submit a comment by itself or read the site session. A missing selection script also leaves its port unclaimed when the agent binds.
- [ ] Verify the original listeners are present before either port transfer, including a missing companion. A post-bind observer starts too late and a focus check alone cannot protect the ports. Keep post-bind rewrites working and test both sides of the first load.
