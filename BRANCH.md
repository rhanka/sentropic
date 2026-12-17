# feat(chat-core): share context estimates and count local requests

## Objective
- [x] Share hosted estimates and zones and count complete local Messages requests.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-b3 with ports 9281/5481/1281 and ENV=test-stp-score last.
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
- [x] Address Hydrogen review findings. Track CI at the pushed head.

## AI Flaky tests
- [x] Offline fixtures only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch stack A3 → B1 → B2 → B3 → B4. Reuse the port allocation serially.

## UAT Management (in orchestration context)
- [x] Qualify the Node entry in isolation. No UI changes.

## Plan / Todo (lot-based)
- [x] Check branch and scope.
- [x] Reproduce RED in packages/chat-core/tests/integration/counter-optional-auth-fatal.test.ts.
- [x] Compare pre-extraction API estimates and round traces. Verify count fallback, authorization and tool deferral.
- [x] Run package regressions, measure additions and verify the packed preview.
- [x] RED — 11 failing fixtures including ignored 401 and 403 responses.
- [x] Compared live old and new API helper paths for 36 snapshots and 11 thresholds. Round traces match for parked and executed calls.
- [x] GREEN — strict TypeScript, 756 chat-core tests and packed JSON turn without UI peers. Verified 400, 404, timeout, invalid or absent count, fatal auth, UTF-8 framing and projected deferral. Repeated the hosted differential after moving measurement before dispatch.
- [x] Production additions against feat/stp-score-b2 — 120.
- [x] Preview `/home/antoinefa/src/sentropic/tmp/clones/stp-score/tmp/preview-b3-review/sentropic-chat-core-0.3.4.tgz`
- [x] SHA-256 `42c6f2276cf8a22ab64410f127238e494156006dcafc4c0ec4c970002a7b6f8e`
- [x] Merged B2 safeguards. Hydrogen M3 RED — shell lost stderr beyond 1 KiB and executed despite an oversized default projection.
- [x] Hydrogen M3 GREEN — 768 package cases plus two late rejection probes passed. L6 did not reproduce. Promise.race handles both input rejections.
