# Feature: Remote R2 broker review for PR #1228

## Objective
- [x] Verify channel isolation and opaque terminal identity against the candidate and the published h2a client.

## Scope / Guardrails
- [x] Use clone `tmp/clones/remote-r2`, `feat/remote-r2`, API 9591, UI 5791, Maildev 1591, `ENV=test-remote-repin`.
- [x] Use Make with two test workers at most. Leave merge and preprod activation to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
  - `.github/workflows/remote-candidate.yml`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`

## Merge from main
- [x] BR-R2-EX1 Import upstream changes only from #1237 and its ancestors. Shared CI and lock updates. Revert the merge as a unit if required.

- [x] BR-R2-EX2 Qualify and publish a Remote candidate on merged main only. Remove the workflow to roll back publication. No deploy credentials.

## Feedback Loop
- [x] Re-pin h2a after h-cond publishes and require zero failures in strict mode before activation.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the broker review.

## Plan / Todo (lot-based)
- [x] Require the approved preprod bound and keep expiry deployment-specific.
- [x] Separate migration from rollout and pin the qualified registry image.
- [x] Supply a guarded candidate publication path.
- [x] Verify the inherited commits and push them intact.
- [x] Close Hydrogen 3–5 in broker.test.ts and the step-up intent, and verify relocation-equivalence.test.ts.
- [x] Wire the published h2a projector and terminal bridge to a deterministic native inventory.
- [x] Assert refusal on the broker-allocated channel and a subsequent renewal on the original trunk.
- [x] Exercise Hydrogen 1–2 in interop-gate/cases.ts with a real browser connection and workstation catalogue.
- [x] Remove the catalogue patch, re-signing and wire translations for the v2 client.
- [x] Remove the resolved channel-refusal expectation after observing a renewal on the original trunk.
- [x] Assert negotiation, opaque identities and ISO deadlines on the unmodified wire.
- [x] Check lifecycle with an actively observed terminal.
- [x] Clear the 14 resolved expectations.
- [x] Pin @sentropic/h2a 0.98.13-rc.6 and check the registry tarball URL and SHA-512.
- [x] Keep the workstation home on tmpfs and pass strict rc.6 interop (20 passed, 0 exemptions, 0 failed).
- [x] Build the image, run typecheck, lint and the Remote suite (500 passed, 39 skipped).
- [x] Default to strict mode and guard the 20 distinct cases with zero exemptions.
- [ ] Check PR CI and release the dedicated test environment.
