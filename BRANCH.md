# feat(chat-core): replay complete Messages groups across rounds and turns

## Objective
- [x] Replay complete ordered call/result groups and expose success only after commit.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-b2 with ports 9281/5481/1281 and ENV=test-stp-score last.
- [x] Keep 0.3.4 for the preview. The conductor owns release 0.3.5.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.

## Feedback Loop
- [x] Address Hydrogen review findings. Track CI at the pushed head.

## AI Flaky tests
- [x] Offline fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch stack A3 → B1 → B2 → B3 → B4. Reuse the port allocation serially.

## UAT Management (in orchestration context)
- [x] Qualify the Node entry in isolation. No UI changes.

## Plan / Todo (lot-based)
- [x] Check branch and scope.
- [x] Reproduce RED in packages/chat-core/tests/integration/two-groups-same-ids.test.ts.
- [x] Check replay, error IDs, text and journal failure across turns.
- [x] Run package regressions, measure additions and verify the packed preview.
- [x] RED — Dropped assistant text, missing error flags and success after cancellation.
- [x] GREEN — strict TypeScript, 744 chat-core tests and packed JSON turn without UI peers. Closed A review 1–4 in this slice. Checked cursors, cancellation during commit, local counter extension parity, persisted reasoning, block order and the Node mapper export.
- [x] Production additions against feat/stp-score-b1 — 49.
- [x] Preview `/home/antoinefa/src/sentropic/tmp/clones/stp-score/tmp/preview-b2-review/sentropic-chat-core-0.3.4.tgz`
- [x] SHA-256 `27cee847e8210c0b310b06ae0ad29b2ef38da40b48eeeb2d7e11dc54ad3cb952`
- [x] Merged B1 effect fixes. Strict types, 754 tests and isolated archive passed.
