# feat(chat-core): compact complete groups with atomic checkpoints

## Objective
- [x] Summarize complete older groups through the selected gateway and commit a recounted checkpoint.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-b4 with ports 9281/5481/1281 and ENV=test-stp-score last.
- [x] Keep 0.3.4 for the preview. The conductor owns release 0.3.5.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/**`
  - `api/src/services/chat-service.ts`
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
- [ ] Verify CI and address review findings before conductor integration.

## AI Flaky tests
- [x] Offline fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch stack A3 → B1 → B2 → B3 → B4. Reuse the port allocation serially.

## UAT Management (in orchestration context)
- [x] Qualify the Node entry in isolation. No UI changes.

## Plan / Todo (lot-based)
- [x] Check branch and scope.
- [x] Reproduce RED in packages/chat-core/tests/integration/compact-whole-groups.test.ts.
- [ ] Verify whole-group retention, /compact focus, automatic pressure, rollback and hosted summary parity.
- [ ] Run package regressions, measure additions and verify the packed preview.
- [x] RED — All five fixtures failed. The command exceeded the budget, automatic compaction was absent and compact() rejected before a summary request.
- [x] Matched 40 differential API summary traces across five providers, including the exact hosted prompt, model selection, tail and 700-token cap.
- [x] Reran the same differential after injecting the server summarizer into the shared compactor.
