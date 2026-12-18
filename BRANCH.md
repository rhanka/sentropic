# feat(chat-core): release scoped Node agent sessions in 0.3.5

## Objective
- [x] Expose scoped Node sessions, share hosted round handling, validate Messages and gate tool execution against approval and context limits.
- [x] Keep the full transcript while trimming retained results and summarizing complete tool rounds under pressure.

## Scope / Guardrails
- [x] Finalize A1 through B5 in tmp/stp-score-a1 with ports 9691/5891/1691 and ENV=test-stp-release last.
- [x] Keep the preview evidence below at 0.3.4. Prepare 0.3.5 for publication by CI after the conductor merges.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/**`
  - `packages/cluster-mesh/**`
  - `packages/contracts/**`
  - `packages/remote/**`
  - `tools/memory-mcp-l5/artifacts/**`
  - `scripts/ci/tool-locks.json`
  - `Makefile`
  - `docs/operations/live-storage-sqlite.md`
  - `spec/QUALIFICATION_MODULE_STORAGE_Q0.md`
  - `api/src/services/chat-service.ts`
  - `package-lock.json`
  - `ui/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.
  - [x] BRSTP-EX1 — Include the shared hosted round driver from A2 and the two workspace locks for 0.3.5. To roll back, revert the stack and lock updates together.

## Feedback Loop
- [x] BR1223-EX2 — Integrate main 61dfc478e on the PR branch to resolve the #1224 conflicts. Accept only the upstream Makefile and upstream chat, storage and tool changes. Reconcile the two releases, fixture locks and Remote digest. Roll back by reverting this integration on the topic branch.
- [x] Close Hydrogen M4 on top of #1249.

## AI Flaky tests
- [x] Offline fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch stack A1 → A2 → A3 → B1 → B2 → B3 → B4 → B5. Reuse the port allocation serially.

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
- [x] Merge main at ee565d200 into the assembled A1 through B5 stack at 731cc00aa without conflicts.
- [x] Check npm latest (0.3.4), document 0.3.5 and refresh both workspace locks through chat-migration-lockfiles.
- [x] Update the release assertion in tests/runtime/chat-core-host.spec.ts after it rejected the new manifest version. Keep exact version matching.
