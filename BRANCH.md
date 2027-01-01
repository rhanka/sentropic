# Feature: Pages — kept comments (increment 1)

## Objective
Keep submitted Pages comments on the installed device until the server confirms them, enforce person matching on comment requests, and support offline sign-out cleanup.

## Scope / Guardrails
- Scope limited to increment 1 in `packages/site-header` (private) and `packages/pages` (private).
- No migration, no published package changed, no version raised, no service worker, no kept page, nothing in `packages/remote`, no new screen.
- Do not touch `packages/pages/shell/svelte/src/selection/**` or `packages/pages/core/src/review/anchor.ts`.
- Work in isolated worktree `tmp/stp-engines` on branch `feat/pages-kept-comments` from `origin/feat/remote-phone`.
- Atomic commits under 150 lines via `make -s commit MSG="..."` after separate `git add`.
- All code, comments, commits and PR text in English; user-facing copy in French and English per design section 6.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/site-header/package.json`
  - `packages/site-header/src/kept.ts`
  - `packages/pages/server/router.ts`
  - `packages/pages/server/comments/comments.ts`
  - `packages/pages/shell/svelte/src/api.ts`
  - `packages/pages/shell/svelte/src/outbox.ts`
  - `packages/pages/shell/svelte/src/reader-comments.ts`
  - `packages/pages/shell/svelte/src/Reader.svelte`
  - `packages/pages/shell/svelte/src/App.svelte`
  - `packages/pages/shell/svelte/src/style.css`
  - `packages/pages/tests/kept.test.ts`
  - `packages/pages/tests/comment-outbox.test.ts`
  - `packages/pages/tests/comments-person-header.test.ts`
  - `packages/pages/tests/kept-comments-browser.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/shell/svelte/src/selection/**`
  - `packages/pages/core/src/review/anchor.ts`
  - `packages/remote/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- No active blockers.

## AI Flaky tests
- Not applicable (no AI tests in scope).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single focused increment on one branch)
- [ ] **Multi-branch**
- Rationale: Increment 1 is a single tightly coupled feature slice owned by one builder.

## UAT Management (in orchestration context)
- UAT runs on preproduction phone (iPhone and Android installed app) after CI passes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `CLAUDE.md`, `rules/MASTER.md`, `DECISIONS.md`, and `DESIGN.md` sections 1, 2, 4, 5, 6, 8.
  - [x] Confirm worktree `tmp/stp-engines` on `feat/pages-kept-comments` via `harness check branch`.
  - [x] Validate scope boundaries and create `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.

- [x] **Lot 1 — Server person mark and session end**
  - [x] Return `person` and `sessionEndsAt` from `GET /auth/me` in `packages/pages/server/router.ts`.
  - [x] Refuse `/api/comments/**` requests carrying a mismatched `x-pages-person` header before any write in `packages/pages/server/router.ts` and `packages/pages/server/comments/comments.ts`.
  - [x] Add `packages/pages/tests/comments-person-header.test.ts`.

- [x] **Lot 2 — Shared kept storage module**
  - [x] Create `packages/site-header/src/kept.ts` and export `./kept` in `packages/site-header/package.json`.
  - [x] Implement installed-mode guard, transactional generation guard, clock rollback and session end checks, `BroadcastChannel` notifications, IndexedDB and memory backends, and offline sign-out mark helpers.
  - [x] Add `packages/pages/tests/kept.test.ts`.

- [x] **Lot 3 — Pages comment outbox and reader comments client**
  - [x] Update `packages/pages/shell/svelte/src/api.ts` with `person`, `sessionEndsAt`, and logout request helper.
  - [x] Update `packages/pages/shell/svelte/src/reader-comments.ts` to send `x-pages-person` and prepare exact create/reply payloads.
  - [x] Create `packages/pages/shell/svelte/src/outbox.ts` storing exact request bodies and release header, handling all response statuses, 409 check, 7-day/30-day/50-comment limits, and retry triggers.
  - [x] Add `packages/pages/tests/comment-outbox.test.ts`.

- [x] **Lot 4 — Shell UI integration and browser tests**
  - [x] Wire outbox submit, 401 handling, and person change handling in `packages/pages/shell/svelte/src/Reader.svelte`.
  - [x] Wire outbox lifecycle, waiting/refused alerts, copy/delete actions, and offline sign-out flow with confirmation in `packages/pages/shell/svelte/src/App.svelte` and `packages/pages/shell/svelte/src/style.css`.
  - [x] Add `packages/pages/tests/kept-comments-browser.test.ts`.

- [ ] **Lot 5 — Final validation**
  - [x] Verify scope via `harness check scope`.
  - [ ] Push `feat/pages-kept-comments` and open draft PR targeting `feat/remote-phone`.
  - [ ] Record CI run number and report in `BUILD-1-OUT.md`.

- [ ] **Lot 6 — Increment 1 review**
  - [x] Share the server person mark and exercise both admission checks.
  - [x] Report and retry kept erasure and open existing storage without creating it in a tab.
  - [x] Bind each prepared comment to its reader and reuse the online retry path for an outstanding draft.
  - [x] Keep the reader current after an account read and apply committed receipts to the listing.
  - [x] Adopt current generations, persist all request bodies before sending, and handle receipts and refusals.
  - [x] Group waiting comments and restore focus after dismissing sign-out confirmation.
  - [x] Cover guard changes, failed writes, unreadable responses, and revoked access in the outbox unit suite.
  - [x] Cover interrupted receipts, concurrent sends, and sign-out focus in the browser.
  - [x] Cover account recovery, fallback replay, and the narrow French waiting list in the browser.
  - [x] Cover failed erasure and non-installed storage in the browser.
  - [x] Configure the Pages browser fixture with its issuing session registry and verify the sign-out callback.
  - [x] Open the app with its retry message while erasure fails, follow the resynced person on the legacy reader, and forget retry ids only for a different definite person.
  - [x] Answer held browser requests from the test server and poll the kept store until it is empty.
  - [ ] Push the corrections and dispatch CI for the corrected head.
