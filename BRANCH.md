# Feature: Review published Pages with portable annotations

## Objective
- [x] Anchor discussions to blocks, passages and drawings across reader widths.

## Scope / Guardrails
- [x] Work on feat/pages-comments-module. Use Make with ENV=test-pages-comments-real last and loopback fixtures.
- [x] Keep the existing review surfaces, permissions and version binding. Leave the rendered Remote bar unchanged.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package-lock.json`
  - `packages/pages/**`
  - `apps/joint/Dockerfile`
  - `apps/joint/image.mk`
  - `apps/joint/tests/image/**`
  - `packages/remote/scripts/candidate-gate.sh`
  - `packages/remote/tests/interop-gate/cases.ts`
  - `packages/remote/tests/interop-verdict.test.ts`
  - `packages/remote/src/ui/chat/session.ts`
  - `packages/remote/tests/chat-composer.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`, `packages/remote/src/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`
- **Exception process**:
  - [x] BR01-EX1: Merge the requested Pages port including inherited joint image and Remote test changes only. No independent Remote or joint changes. Revert the integration merge to roll back.
  - [x] BR01-EX2: Align only the Pages dependency tree in the root lock so Remote can validate the workspace. Revert the lock update with the Pages dependency change on rollback.
  - [x] BR01-EX3: The conductor requested a separate fix for stale Send after cancellation. Allow only the Remote session draw order and its composer regression tests. Revert this commit to roll back.

## Feedback Loop
- [x] Verify that one frame enables Send after cancellation and blocks it on a new workstation question in chat-composer.test.ts.
- [x] Use published Svelte components only. Pages is private. No publication.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the shared binding and its first consumer.

## UAT Management (in orchestration context)
- [ ] Owner review on the draft head before merge.

## Plan / Todo (lot-based)
- [x] Compare reader, server and mockup. Keep missing mutations and agent dispatch hidden.
- [x] Preserve old pins and validate optional context, element coordinates and preview in D12.
- [x] Integrate the shared selection modules into the isolated frame without changing CSP.
- [x] Provide keyboard controls, FR/EN labels, desktop panel and compact phone sheet.
- [x] Verify comments-d12-annotation.test.ts, artifact-frame.test.ts, reader-agent.test.ts and head-prefix.test.ts.
- [ ] Check comments-ui.test.ts against PostgreSQL in CI. No local database or migration.
- [x] Inspect light and dark layouts at desktop and phone widths with fixture data.
- [x] Prepare branch scope and local reader on loopback.
- [x] Reuse the mockup DOM snapshot and table grid.
- [x] Import blocks and text from the design system Pages preview (tools/site-bar/selection).
- [x] Import shapes from the design system Pages preview (tools/site-bar/selection).
- [x] Import preview from the design system Pages preview (tools/site-bar/selection).
- [x] Cap metadata at 8 KiB and previews at 96 × 56 without a migration.
- [x] Verify seven D12 cases including canonical hashing and old comments.
- [x] Serialize block and text picks with bounded shape thumbnails.
- [x] Build the companion independently of the pinned agent.
- [x] Verify the separate raw script route and unchanged agent bytes in thirteen checks.
- [x] Admit a single in-viewport pick per arm on a dedicated channel.
- [x] Project annotations in the shell without disclosing saved content to the document.
- [x] Add the localized compact composer, preview and element checklist.
- [x] Keep geometry in SVG attributes under the shell policy.
- [x] Bind selection, author grants, release reset and post lifecycle.
- [x] Inspect the real reader on a table cell at 1440 and 390.
- [x] Update accessible-name assertions for the localized published components.
- [x] Pass all 29 existing frame cases and three added reader cases.
- [x] Keep plain comment bodies intact while escaping HTML delimiters in JSON.
- [x] Test column creation, reload at 390 and 1024, removed rows, and compact thread replies.
- [x] Use the design system Pages preview geometry and verify English replies, resolution, reopening, text and lasso at two widths.
- [x] Run 61 offline contract, listing, navigation, agent and protocol tests and share one browser per case.
- [x] Reject inconsistent frame dimensions and pass the 61 contract and 33 reader tests.
- [x] Test repeated taps, 44 px level buttons, Escape and phone confirmation before keyboard entry.
- [x] Pass 34 browser cases, 61 offline checks, four static page checks and a clean scoped Svelte check.
- [x] Mark reader bodies and anchor text as untrusted in the tool contract.
- [x] Bound snapshot depth, work and mutation frequency before projecting any document.
- [x] Use word-aware partial hits and move keyboard focus with each selection level.
- [x] Compose the localized detail view from published avatars, buttons and reply composer.
- [x] Use flat numbered rows, two counted tabs and a compact sheet with a checked panel binding.
- [x] Open list and permitted tools directly and retain the header invoker across languages.
- [x] Place one numbered pin per thread beside the table and limit saved outlines to hover, focus or selection.
- [x] Pin the companion digest, bind the configured parent origin and reject stale watches.
- [x] Verify direct access, focus, tab counts, pin placement and reflow in 34 reader cases.
- [x] Match the reference header, split toolbar, responsive sheet proportions and numbered circles.
- [x] Cover coincident pins, single active tool, grazed margins, manual edit limits and English reply retry.
- [x] Center multi-cell selections when the whole table fits above the mobile sheet.
- [x] Keep structural hover labels short and apply the column coverage and selected-control rules.
- [x] Distinguish limited snapshots from missing anchors throughout capture, geometry and the thread panel.
- [x] Skip non-rendered subtrees in snapshot budgets and bound word measurements per drawing.
- [x] Restore the invoking pin or header control and join geometry, labels and reveal by thread.
- [x] Write the historical pin marker and keep bounded drawing metadata in the visual binding.
- [x] Use real design system block anchors for rollback, including after changing a selection level.
- [x] Pin the updated frame asset and declare the stroke budget regression fixture.
- [x] Exercise canonical records through both reader bundles and both creation validators on rollback.
- [x] Integrate the requested Pages port and keep its inherited joint image checks intact.
- [x] Merge the live Pages port locally, including author actions, read limits, streaming and MCP writes.
- [x] Include the follow-up port's driver deadlines and slow-download image tests.
- [x] Expose author edits, inline delete confirmation, moderation and localized edit dates.
- [x] Assert the complete link, agent and selection script prefix in streaming and database fixtures.
- [x] Verify the integrated reader build and Svelte types against the offline header and design system.
- [x] Keep the entire hover label inside the table, including font ascent.
- [x] Wait for review mode before offering capture and exercise two annotations with the same surface key.
- [x] Exercise both download formats, phone labels and a stopped export in Chromium with and without the database.
- [x] Use the published bilingual label pack for old anchors and keep only the Pages-specific label overrides.
- [x] Synchronize drawing gestures with the frame's actual capture surface before testing the hit area.
- [x] Match the edit and post actions, keep retry and confirmation labels intact and stack numbered pins with room for the focus ring.
- [x] Count sibling positions once per snapshot and reveal drawings beyond the first 128 threads within the existing projection budget.
- [x] Verify the Remote workspace install plan against the Pages and site-header manifests without changing any unrelated packages.
- [x] Keep selection module paths stable across linked and installed dependencies and check the same SHA-256 at build and startup.
- [x] Verify the exact reader script sequence in joint image publications and slow downloads.
