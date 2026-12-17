# refactor(chat-core): share the API generation driver

## Objective
- [x] Keep API policy in ChatService and share iteration, resets, continuations and exits with the Node agent.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-a2 with ports 9281/5481/1281 and ENV=test-stp-score last.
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
- [x] Multi-branch stack #1242 → A1 → A2 → A3. Reuse the port allocation serially.

## UAT Management (in orchestration context)
- [x] Qualify the Node entry in isolation. No UI changes.

## Plan / Todo (lot-based)
- [x] Verify branch and scope against the ruling.
- [x] Reproduce RED in packages/chat-core/tests/integration/same-round-trace.test.ts.
- [x] Compare runtime events, checkpoints, steer and tools with the original loop.
- [x] Route api/src/services/chat-service.ts and src/agent.ts through the typed driver.
- [x] Verify GREEN, package regression tests and production line count.
- [x] RED missing assistant-rounds.js → GREEN 715 tests in 52 files. API typecheck passed and scoped lint returned four existing no-console warnings.
- [x] Compared the original and extracted ChatService loop blocks in isolation with identical ChatRuntime adapters, a steer and a wire tool call. Events, checkpoints, tool inputs, model traces and exit agreed for both parked and continued runs.
- [x] Production additions vs 45149515d total 50 (12 API, 38 core).
- [x] Replaced partial fixture casts with typed runtime ports. Strict fixture compilation and all 715 tests passed with both tool routes.
