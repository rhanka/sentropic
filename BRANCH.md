# Feature: Remote — kept prepared messages (increment 2)

## Objective
Keep prepared Remote conversation messages on the installed device across restarts using the shared kept store, mark outgoing messages before requests leave, reconcile against live session digests and threads, and support confirmed and offline sign-out cleanup.

## Scope / Guardrails
- Scope limited to increment 2 in `packages/site-header/src/kept.ts` and `packages/remote/**`.
- No service worker, no kept list, no kept conversation, nothing in `packages/pages`, no migration, no published package changed, no version raised.
- Work in isolated worktree `tmp/pages-split` on branch `feat/remote-kept-message` from `origin/feat/pages-kept-comments`.
- Atomic commits under 150 lines via `make -s commit MSG="..."` after separate `git add`.
- All code, comments, commits and PR text in English; user-facing copy in French and English per design section 6.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/site-header/src/kept.ts`
  - `packages/remote/equivalence.json`
  - `packages/remote/src/ui/i18n/messages.ts`
  - `packages/remote/src/ui/chat/drafts.ts`
  - `packages/remote/src/ui/chat/commands.ts`
  - `packages/remote/src/ui/chat/model.ts`
  - `packages/remote/src/ui/chat/session.ts`
  - `packages/remote/src/ui/chat/controls.ts`
  - `packages/remote/src/ui/chat/Conversation.svelte`
  - `packages/remote/src/ui/chat/Composer.svelte`
  - `packages/remote/src/ui/catalogue/index.ts`
  - `packages/remote/src/ui/catalogue/view.ts`
  - `packages/remote/src/ui/shell/header.ts`
  - `packages/remote/src/ui/shell/app.ts`
  - `packages/remote/tests/chat-drafts.test.ts`
  - `packages/remote/tests/chat-commands.test.ts`
  - `packages/remote/tests/live-shell-ui.test.ts`
  - `packages/remote/tests/header-ui.test.ts`
  - `packages/remote/tests/ui-language.test.ts`
  - `packages/remote/tests/kept-messages.test.ts`
  - `packages/remote/tests/fixtures/ui/site.ts`
  - `packages/remote/tests/pipeline.test.ts`
  - `packages/remote/tests/browser-gate/kept.browser.ts`
  - `packages/remote/tests/browser-gate/login.browser.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/**`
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
- Rationale: Increment 2 is a single tightly coupled feature slice owned by one builder.

## UAT Management (in orchestration context)
- UAT runs on preproduction phone (iPhone and Android installed app) after CI passes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `CLAUDE.md`, `rules/MASTER.md`, `DECISIONS.md`, and `DESIGN.md` sections 1, 2, 4, 5, 6, 8.
  - [x] Confirm worktree `tmp/pages-split` on `feat/remote-kept-message` via `harness check branch`.
  - [x] Validate scope boundaries and author `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.

- [x] **Lot 1 — Shared kept store extensions**
  - [x] Allow window injection in `isStandaloneApp`, per-site pending sign-out keys, and transactional write/delete predicates in `packages/site-header/src/kept.ts`.

- [x] **Lot 2 — Remote messages and kept draft book**
  - [x] Add bilingual copy in `packages/remote/src/ui/i18n/messages.ts`.
  - [x] Implement SHA-256 person/session/message digests, debounced and hidden-flush persistence, two-window non-overwrite guard, and thread arrival matching in `packages/remote/src/ui/chat/drafts.ts`.

- [x] **Lot 3 — Chat commands, model, session, and composer UI**
  - [x] Parse `createdAt` on user messages in `packages/remote/src/ui/chat/model.ts`.
  - [x] Mark records left transaction-complete before requests on every sending path, fall back online if the write fails, and settle records on sent or refused answers in `packages/remote/src/ui/chat/commands.ts`.
  - [x] Remove restored left texts already shown in the live thread after their send moment in `packages/remote/src/ui/chat/session.ts`.
  - [x] Surface restored draft and may-have-arrived notices in `packages/remote/src/ui/chat/controls.ts` and `packages/remote/src/ui/chat/Conversation.svelte`.

- [x] **Lot 4 — Catalogue and shell sign-out integration**
  - [x] Reconcile live catalogue rows by session digest and return unmatched kept texts to copy in `packages/remote/src/ui/catalogue/index.ts`.
  - [x] Wire kept store lifecycle, sign-out confirmation for waiting texts, erase-first sign-out, 401 sign-out redirect, and offline pending sign-out completion in `packages/remote/src/ui/shell/header.ts` and `packages/remote/src/ui/shell/app.ts`.

- [x] **Lot 5 — Unit tests, browser gate, and equivalence manifest**
  - [x] Add unit tests covering increment 2 and every requirement in `packages/remote/tests/kept-messages.test.ts`, `chat-drafts.test.ts`, `live-shell-ui.test.ts`, `header-ui.test.ts`, and `ui-language.test.ts`.
  - [x] Add `packages/remote/tests/browser-gate/kept.browser.ts`, register it in `login.browser.ts`, and update `packages/remote/equivalence.json`.

- [ ] **Lot 6 — Increment 2 review**
  - [x] Integrate the corrected Pages base.
  - [x] Bound kept message writes and check restored messages against their thread.
  - [x] Add regression coverage for draft return and sign-out with unavailable storage.
  - [x] Address the Pages static, Remote browser, and Remote package test failures from CI run 53135042678.
  - [x] Plumb abort signals into kept erase and owner sync, require a published list for give-back, settle committed writes and mounted erase retries, clear dismissed drafts, and avoid caching failed digests.
  - [x] Add regression tests for aborted erase and owner sync and for writes committed before abort.
  - [x] Add regression tests for pre-list give-back and dismissed or copied draft non-resurrection.
  - [ ] Push `feat/remote-kept-message`, dispatch CI and write `FIX-3-OUT.md`.
