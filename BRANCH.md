# feat(chat-core): open the Node agent text entry

## Objective
- [x] Run bounded text turns through ChatRuntime with host-supplied scope and transport.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-a1 with ports 9281/5481/1281 and ENV=test-stp-score last.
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
- [ ] Verify CI and address review findings before conductor integration.

## AI Flaky tests
- [x] Offline fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch stack #1242 → A1 → A2 → A3. Reuse the port allocation serially.

## UAT Management (in orchestration context)
- [x] Qualify the Node entry in isolation. No UI changes.

## Plan / Todo (lot-based)
- [x] Verify branch and scope against the ruling.
- [x] Reproduce RED in packages/chat-core/tests/integration/core-text-one-turn.test.ts.
- [x] Export ./agent and extend tests/node-imports.mjs.
- [x] Pack the preview for h2a and record its SHA-256.
- [x] Verify GREEN, package regression tests and production line count.
- [x] RED missing agent.js → GREEN 711 tests in 51 files, including Node import guard and timeout.
- [x] Production additions vs f8e3a43f7 total 136, or 140 including README.
- [x] Preview `sentropic-chat-core-0.3.4.tgz` via make pack-chat-core, SHA-256 `edf1e2dcf740cd61a7cbaa66653be419df59f05465072bedb2a8fe293231842e`.
