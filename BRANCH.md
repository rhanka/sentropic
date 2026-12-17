# feat(chat-core): gate in-process tools and shell effects

## Objective
- [x] Dispatch through ChatRuntime, require approval and durable effect records, meter reported usage.

## Scope / Guardrails
- [x] Make only in tmp/stp-score-b1 with ports 9281/5481/1281 and ENV=test-stp-score last.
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
- [x] Reproduce RED in packages/chat-core/tests/integration/denied-call-never-runs.test.ts.
- [x] Verify denial, validation, shell bounds and ambiguous effects.
- [x] Run package regressions, measure additions and verify the packed preview.
- [x] RED — All four dispatch fixtures failed with Invalid text session configuration.
- [x] GREEN — strict TypeScript, 740 chat-core tests and packed JSON turn without UI peers. Repeated wire IDs stop before execution. Full replay and budget policy follow in B2 and B3.
- [x] Production additions against feat/stp-score-a3 — 103.
- [x] Preview `/home/antoinefa/src/sentropic/tmp/clones/stp-score/tmp/preview-b1-review/sentropic-chat-core-0.3.4.tgz`
- [x] SHA-256 `3917abd19a699b32028385119ff38ec4b148040aa30ee738a9b90d612f55aedb`
- [x] Hydrogen H1/H2 RED — nine failures covering effect replay, pre-intent exceptions and malformed shell timeouts.
- [x] Hydrogen H1/H2 GREEN — 750 tests, strict types and isolated archive. Keep IDs across turns and latch only after intent starts.
