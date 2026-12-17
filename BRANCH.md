# fix(chat-core): compact older tool results within active turns

## Objective
- [x] Keep the full transcript while trimming retained results and summarizing complete tool rounds under pressure.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-b5 with ports 9281/5481/1281 and ENV=test-stp-score last.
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
- [x] Close Hydrogen M4 on top of #1249.

## AI Flaky tests
- [x] Offline fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch stack A3 → B1 → B2 → B3 → B4 → B5. Reuse the port allocation serially.

## UAT Management (in orchestration context)
- [x] Qualify the Node entry in isolation. No UI changes.

## Plan / Todo (lot-based)
- [x] Check branch and scope.
- [x] Reproduce both pressure failures in packages/chat-core/tests/integration/compact-whole-groups.test.ts.
- [x] Recount and checkpoint the retained view while preserving complete journal entries.
- [x] Verify strict types, package tests, router and isolated Node preview.
- [x] RED — recounted retained tail exceeded the budget and a second complete tool round hit the hard stop.
- [x] Keep in-flight summaries provisional so a failed journal cannot expose a partial turn. Persist the recounted committed view, coverage and digest together.
- [x] Production additions against feat/stp-score-b4 — 56.
- [x] Preview `/home/antoinefa/src/sentropic/tmp/clones/stp-score/tmp/preview-b5-review/sentropic-chat-core-0.3.4.tgz`
- [x] SHA-256 `04f2f103c2971d4abb20863a7728dc74d5c8f939829bb325e7efae30b58f1748`
- [x] GREEN — 796 tests, strict types, isolated Node archive, four router cases, 36 budget traces and 40 hosted summaries passed.
