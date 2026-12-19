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
  - `packages/cluster-mesh/tests/packaging/remote-consumer.spec.ts`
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
- [x] BR1277-EX3. Run the shared probe from the existing packed Remote consumer test in the lazy CI lane. This touches one packaging spec and no workflow. Revert the test registration to roll back.
- [x] BR1277-EX2. The transport CI caught an unlocked archive install. Use the frozen consumer resolver and verify the lockfile gate.
- [x] BR1277-EX1. The 0.32.0 bump otherwise refuses the packaged Comments module. Move only its upper bound and rejection test to 0.33.0. Revert both with the version bump.
- [x] Register the new exports and SessionTurnEvent type closure. Validate detached profile checks with both trunk ownership inventories.
- [x] Use only allow (once) and deny under the binding design §§2.2 and 3.2. Legacy peers without a watch remain terminal-only.

## AI Flaky tests
- [x] No provider calls or flaky exclusions.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Independent shared library lane for transport, projection and commands.

## UAT Management (in orchestration context)
- [x] Package checks here. Integrated browser and native delivery belong to G1.

## Plan / Todo (lot-based)
- [x] Integrate origin/main 59c70f8fe and retain the 0.38.19 llm-mesh fixture.
- [x] Align the generic codec and schema with the two one-use choices. Document the h2a boundary and link sequencer.
- [x] Execute the packed vectors in the existing lazy qualification lane via tests/packaging/remote-consumer.spec.ts.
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
- [x] X0 Run decoder, history, projection and turn regression suites plus consumer fixtures.
- [x] All five required checks passed on 27e386303. No review threads were open at handoff.
- [x] Confirm allow and deny through packed approvals, native delivery, resolution and gap frames.
- [x] Verify independent install of both archives with llm-mesh 0.38.18, TypeScript and SSE output.
- [x] Verify chat-server 0.5.0 SHA-256 `637fb9e8a8dea94ad5fd30789942aea1ec7ba39eec9cd627173796ad7b6fd00b`.
- [x] Pass 2270 llm-mesh, 796 chat-core, 558 chat-ui, 32 chat-server and 104 PostgreSQL API session-turn tests. Use one worker per suite, Docker init for subprocess handling and threads for the chat suites.
- [x] Keep this branch independent of sibling merges. Release and integrated native qualification remain with the conductor.
- [x] Pass cluster-mesh lint, typecheck and the full default suite with 3333 passed, 382 skipped and two todo. Use tmpfs for SQLite.
- [x] Pass chat-server typecheck and the cluster-mesh candidate build, verification and isolated CI installation with identical SHA-256.
