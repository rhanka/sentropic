# Feature: Remote R2 broker review for PR #1228

## Objective
- [ ] Verify channel isolation and opaque terminal identity against the candidate and the published h2a client.

## Scope / Guardrails
- [x] Use clone `tmp/clones/remote-r2`, `feat/remote-r2`, API 9221, UI 5421, Maildev 1221, `ENV=test-remote-cond5`.
- [x] Use Make with two test workers at most. Leave merge and preprod activation to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/auth/step-up-start.ts`
  - `packages/remote/src/broker/broker.ts`
  - `packages/remote/equivalence.json`
  - `packages/remote/tests/broker.test.ts`
  - `packages/remote/tests/interop-gate/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [ ] Re-pin h2a after h-cond publishes and require zero failures in strict mode before activation.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the broker review.

## Plan / Todo (lot-based)
- [x] Verify the inherited commits and push them intact.
- [x] Close Hydrogen 3–5 in broker.test.ts and the step-up intent, and verify relocation-equivalence.test.ts.
- [x] Wire the published h2a projector and terminal bridge to a deterministic native inventory.
- [x] Assert refusal on the broker-allocated channel and a subsequent renewal on the original trunk.
- [x] Exercise Hydrogen 1–2 in interop-gate/cases.ts with a real browser connection and workstation catalogue.
- [x] Limit decimal and catalogue translations to the 0.98.12 pin in non-strict runs.
- [x] Remove the resolved channel-refusal expectation after observing a renewal on the original trunk.
- [ ] Run typecheck, lint, the Remote suite, build-remote-image and test-remote-interop.
- [ ] Check PR CI and release the dedicated test environment.
