# feat(chat-core): validate Messages streams before exposing tool calls

## Objective
- [x] Map JSON and native SSE through the same Messages validator, retaining block identity.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-a3 with ports 9281/5481/1281 and ENV=test-stp-score last.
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
- [x] Reproduce RED in packages/chat-core/tests/integration/stop-before-dispatch.test.ts.
- [x] Check tool IDs, JSON objects, stop matching, cancellation, errors and incomplete frames.
- [x] Verify the lazy gateway framer with the Node entry and rerun prior fixtures.
- [x] Verify GREEN, package regression tests and production line count.
- [x] RED missing mapper and false stream flag → GREEN 21 focused cases, 736 tests in 53 files.
- [x] Reran after fixing empty JSON deltas and unrecognized frames. Compiled gateway 0.26.4 imported lazily by the host produced content_delta and one done.
- [x] Production additions vs 2654d4012 total 144, or 147 including README. Dispatch remains in the later tool lot.
- [x] Integrate the A2 typed trace by merge. Recheck all three fixtures under strict TypeScript.
