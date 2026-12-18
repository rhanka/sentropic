# feat(remote): share structured trunk records and cursor-aware chat SSE

## Objective
- [x] Define the workstation chat wire profile and reusable vectors for Remote and h2a.

## Scope / Guardrails
- [x] No persistence, API execution, publication, deployment or new feature switches.
- [x] Keep terminal credit independent and require direction and an authorized open channel.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package-lock.json`
  - `packages/cluster-mesh/src/trunk/**`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/chat-server/src/index.ts`
  - `packages/chat-server/tests/**`
  - `packages/chat-server/package.json`
  - `packages/chat-server/CHANGELOG.md`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback before changing scope.

## Feedback Loop
- [x] BR1277-EX1. The 0.32.0 bump otherwise refuses the packaged Comments module. Move only its upper bound and rejection test to 0.33.0. Revert both with the version bump.
- [x] Register the new exports and SessionTurnEvent type closure. Validate detached profile checks with both trunk ownership inventories.
- [x] Use allow-once, allow-always and deny. Legacy peers without a watch remain terminal-only.

## AI Flaky tests
- [x] No provider calls or flaky exclusions.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Independent shared library lane for transport, projection and commands.

## UAT Management (in orchestration context)
- [x] Package checks here. Integrated browser and native delivery belong to G1.

## Plan / Todo (lot-based)
- [x] Baseline verified on feat/rcc-mesh. Use Make with 9961, 6161, 1961 and ENV=test-rcc-mesh.
- [x] M1a Bump mesh and align package fixtures.
- [x] M1b Export turn, input and permission refinements.
- [x] M2a Close status, approval and receipt metadata.
- [x] M2b Test boundaries and rejection in tests/remote/sx.spec.ts.
- [x] M3 Validate watch direction, binding and monotone credit in tests/remote/sx-watch.spec.ts.
- [x] M4a Share positive and negative vectors and document consumption.
- [x] M4b Verify packed codec and unchanged terminal vectors.
- [x] T1 Export chat-server SSE with cursor and test exact bytes in tests/sse.spec.ts.
- [x] X0 fixtures exercise both llm-mesh decoders, reject native fields and check for HTTP, turn or shell dispatch in tests/remote/sx-consumer.spec.ts.
- [ ] X0 Run decoder, history, projection and turn regression suites plus consumer fixtures.
- [ ] Gates Verify package checks, manifests, CI and review before handoff.
