# Feature: Pages accepts .mp4 and .webm files in a page release

## Objective
- [x] A page release may contain `video/mp4` and `video/webm` files (short music extracts for the owner), served same-origin under the existing `media-src 'self'` policy.

## Scope / Guardrails
- [x] Both types are already inside the `@sentropic/artifacts` ceiling with magic-byte checks at commit (`packages/artifacts/src/server/mime.ts`): nothing under `packages/artifacts` changes, and no npm-published version is bumped (`@sentropic/pages` is private).
- [x] The browser upload screen keeps accepting only a single `.html` or a `.zip`: media files ride inside a ZIP (or through the MCP/upload tools), never alone as a release entry.
- [x] Make-only workflow, no direct Docker commands. Tests run in CI on dedicated environments, never `ENV=dev`; on this machine only `node --check` runs.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/server/v1/artifacts.ts`
  - [x] `packages/pages/core/src/ports/profile.ts`
  - [x] `packages/pages/tests/v0-ports.test.ts`
  - [x] `packages/pages/tests/raw-address.test.ts`
  - [x] `packages/pages/tests/mcp-oauth.test.ts`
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
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Worktree `tmp/remote-attach` on `feat/pages-media-files` from `origin/main`, clean.
  - [x] Scope confirmed: Pages publish profile (`mimeTypes`, `assetMime`) is the only refusal point; artifacts ceiling and magic checks already cover mp4/webm.
- [x] **Lot 1 — Accept mp4/webm in the Pages profile**
  - [x] `packages/pages/core/src/ports/profile.ts`: `assetMime` gains `mp4` -> `video/mp4`, `webm` -> `video/webm` (ZIP/bundle gate follows automatically).
  - [x] `packages/pages/server/v1/artifacts.ts`: profile `mimeTypes` gains `mp4`, `webm` (tool schemas and upload pages follow from the profile).
  - [x] `packages/pages/tests/mcp-oauth.test.ts`: mirror profile gains `mp4`, `webm`.
  - [x] Lot gate: `node --check --experimental-strip-types` on touched files (no docker/tests on this machine).
- [x] **Lot 2 — Tests**
  - [x] `packages/pages/tests/v0-ports.test.ts`: ZIP gate accepts mp4/webm entries and refuses `.mp3`; `validateFileBytes` (the publish-time magic check) accepts an ftyp mp4 and refuses a `.mp4` without an ftyp box; `audio/mpeg` stays outside the ceiling.
  - [x] `packages/pages/tests/raw-address.test.ts`: a published mp4 is served with `content-type: video/mp4` and `accept-ranges: bytes`, ranges included.
  - [x] Lot gate: `node --check --experimental-strip-types` on touched files; full tests run in CI.
- [ ] **Lot N — Final validation**
  - [ ] `make scope-check` clean.
  - [ ] No version bump: `@sentropic/pages` is private and `packages/artifacts` is untouched.
  - [ ] Draft PR created from this `BRANCH.md`, no label; CI runs the tests.
