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
- [ ] Verify CI and address review findings before conductor integration.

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
- [x] Production additions against feat/stp-score-a3 — 98.
- [x] Preview `/home/antoinefa/src/sentropic/tmp/clones/stp-score/tmp/preview-b1/sentropic-chat-core-0.3.4.tgz`
- [x] SHA-256 `6792e62d06c09911c6de508cd4d877f88b06a40aac1a9609378d9769bb72a6f7`
- [x] Hydrogen H1/H2 RED — nine failures covering effect replay, pre-intent exceptions and malformed shell timeouts.
