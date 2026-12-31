# fix(pages): only a real click inside the published page opens something

## Objective
A frame request to open another page or an outside link is honoured only with a single-use proof of a trusted click, tap or Enter inside the frame, carried on a private port between the reader and the script the router inserts in the page. Activation in the reader window itself authorizes nothing, and neither does a click while a comment tool is armed. Existing published pages keep posting the same messages with no change to them.

## Scope / Guardrails
- Work in `tmp/pages-split` on `fix/pages-frame-click` from `origin/main`; make-only workflow, no new dependency, no longer timeout anywhere.
- No local test, browser or container run: GitHub runs the real-browser tests. Local checks are bounded `node --check` only.
- A real in-frame click, tap or Enter on a link or button opens at once by default; `confirmLinks` and the unsent-text question are unchanged.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/pages/server/reader-links.ts`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/shell/svelte/src/reader-navigation.ts`
  - `packages/pages/shell/svelte/src/navigation-frame.ts`
  - `packages/pages/shell/svelte/src/selection/ReviewCapture.svelte` (FRAMECLICK-EX1 one-line accessor only)
  - `packages/pages/shell/svelte/src/review-frame.ts` (FRAMECLICK-EX2 legacy-armed accessor only)
  - `packages/pages/tests/reader-links.test.ts`
  - `packages/pages/tests/reader-cross-bundle.test.ts`
  - `packages/pages/tests/reader-navigation.test.ts` (FRAMECLICK-EX3 link-shape unit cases only)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/shell/svelte/src/selection/**` (except the single exception below)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/pages/shell/svelte/src/selection/**`
  - `.github/workflows/**`
  - `api/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- FRAMECLICK-EX1 permits one exported read-only accessor line in `packages/pages/shell/svelte/src/selection/ReviewCapture.svelte` so the Reader can tell whether a comment tool is armed. Nothing else under `selection/` changes. Impact: one new exported function, no behaviour change inside the component. Rollback: remove the line and the Reader-side gate that reads it.
- FRAMECLICK-EX2 permits `packages/pages/shell/svelte/src/review-frame.ts` (not under `selection/`): the bound frame source reports whether a legacy block capture is in flight across its `capture()` await, so the Reader can tell a legacy capture is armed after its panel closes. Impact: one boolean accessor on the bound source, no behaviour change inside the frame wiring. Rollback: remove the accessor and the Reader-side gate that reads it.
- FRAMECLICK-EX3 permits `packages/pages/tests/reader-navigation.test.ts`: unit cases for the two closed link shapes, one per transport. Impact: assertions only, no behaviour change. Rollback: remove the added cases and import.

## AI Flaky tests
- Acceptance rule: only non-systematic provider/network nondeterminism counts as flaky; these tests use synthetic fixtures with no AI provider.
- Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- Rationale: one fix, one branch, tests run once in CI.

## UAT Management (in orchestration context)
- [ ] Owner checks production behaviour after merge (in-frame click opens at once; header or panel clicks alone open nothing).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the build order, repository rules and the reader, injected script, selection port and frame script.
  - [x] Create `fix/pages-frame-click` from `origin/main` in a clean `tmp/pages-split`.
- [x] **Lot 1 — In-frame proof**
  - [x] Injected script issues a single-use proof per trusted click, tap or Enter inside the frame over the private port.
  - [x] Reader-side private port with a fresh nonce per frame document and a retained probe.
  - [x] Closed reading of the proof carried by an outside-link request.
- [x] **Lot 2 — Reader wiring**
  - [x] Honour a request only by consuming one fresh proof; drop the reader-window activation check.
  - [x] Refuse and drop proofs while a comment tool is armed; keep `confirmLinks` and the unsent-text question.
- [x] **Lot 3 — Real-browser tests**
  - [x] Outside-link cases: timed script alone, after header, Comments, panel and reader-key gestures; then a true click, tap and Enter in the page.
  - [x] Cross-bundle navigation cases with the same gestures, and a true in-page click just after a header click.
- [ ] **Lot 4 — Validation and handoff**
  - [x] Bounded `node --check` on the touched scripts; scope check before each commit.
  - [x] Atomic commits under 150 lines, push, and open the PR to `main` with label `merge-train`.
