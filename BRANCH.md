# Feature: Pages accepts .mp4 files in a page release

## Objective
- [x] A page release may contain `video/mp4` files, served same-origin under the existing `media-src 'self'` policy, like `video/webm`.

## Scope / Guardrails
- [x] Uses `@sentropic/artifacts` 0.2.40 from npm, whose check reads `ftyp` at byte 4; nothing under `packages/artifacts` changes.
- [x] The browser upload screen is unchanged: media files ride inside a ZIP or through the MCP/upload tools.
- [x] Make-only workflow; tests run in CI; locks written by `make lock-pages` and `make lock-root`.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `package-lock.json`
  - [x] `packages/pages/package.json`
  - [x] `packages/pages/package-lock.json`
  - [x] `packages/pages/server/v1/artifacts.ts`
  - [x] `packages/pages/core/src/ports/profile.ts`
  - [x] `packages/pages/tests/artifacts-host.test.ts`
  - [x] `packages/pages/tests/v0-ports.test.ts`
  - [x] `packages/pages/tests/raw-address.test.ts`
  - [x] `packages/pages/tests/mcp-oauth.test.ts`
  - [x] `packages/pages/shell/svelte/src/**` (French wording only)
  - [x] `packages/pages/tests/any-page-fallback.test.ts`
  - [x] `packages/pages/tests/artifact-frame.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `packages/artifacts/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`

## Feedback Loop

## AI Flaky tests
- [x] Acceptance rule per `rules/workflow.md`; no flaky test expected here.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one small capability change in one package.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Worktree `tmp/pages-split` on `fix/pages-mp4` from `origin/main` (f784521c90), clean.
- [x] **Lot 1 — Accept mp4 in the Pages profile**
  - [x] Pin `@sentropic/artifacts` 0.2.40 and refresh both locks.
  - [x] `assetMime` and the profile `mimeTypes` gain `mp4` -> `video/mp4`.
- [x] **Lot 2 — Tests**
  - [x] ZIP gate accepts mp4 and refuses mp3; the magic check accepts a real mp4 header and refuses webm bytes named mp4.
  - [x] A published mp4 is served with its type, `accept-ranges` and byte ranges.
- [x] **Lot 3 — French wording found by the language review**
  - [x] Address the person as « tu » everywhere, name a former participant correctly, and use plain verbs for moving a draft and unpinning the header.
- [ ] **Lot N — Final validation**
  - [ ] CI green on the pull request.
