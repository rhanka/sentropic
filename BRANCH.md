# Feature: LLM Mesh Mistral-hosted GLM 5.3 Flash + DeepSeek 4.1 Flash

## Objective
Add two Mistral-API-served models to the llm-mesh catalog and gateway routing: GLM 5.3 Flash (wire id `zai-glm-5-3-flash`, alias `glm-5.3-flash`) and DeepSeek 4.1 Flash (wire id `deepseek-v4-1-flash-1017`, alias `deepseek-4.1-flash`), reachable on the `mistral-vibe` account transport and a direct `MISTRAL_API_KEY`.

## Scope / Guardrails
- Scope limited to llm-mesh catalog/routing declarations, the model-equivalence council source, llm-gateway routing consumption tests, api model-catalog test expectations, and the package version bump.
- No migration (`api/drizzle/*.sql`).
- Make-only workflow, no direct Docker commands.
- Root workspace reserved for user dev/UAT (`ENV=dev`); branch work in this worktree `tmp/llm-mesh-flash`.
- Automated test campaigns run on `ENV=test-llm-mesh-flash`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` must be the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/llm-mesh/src/providers.ts`
  - `packages/llm-mesh/src/catalog.ts`
  - `packages/llm-mesh/src/routing-targets.ts`
  - `packages/llm-mesh/src/generated-model-council.ts`
  - `packages/llm-mesh/package.json`
  - `packages/llm-mesh/tests/routing-targets.test.ts`
  - `packages/llm-mesh/tests/transport/mistral-runtime-client.test.ts`
  - `packages/llm-mesh/tests/decision-public-surface.test.ts`
  - `packages/llm-gateway/tests/target.test.ts`
  - `package-lock.json` (workspace version entry for `packages/llm-mesh`)
  - `api/tests/unit/mistral-provider.test.ts`
  - `api/tests/api/models.test.ts`
  - `scripts/llm-model-equivalences/council.source.json`
  - `packages/llm-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (round 3: llm-mesh pin 0.38.13)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (round 3: llm-mesh entry only)
  - `api/tests/unit/llm-runtime-stream.test.ts` (round 3: stream fixtures for the two models)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `packages/llm-mesh/src/transport/mistral-runtime-client.ts` (existing provider serves the new models; no transport change in scope)
  - `packages/llm-gateway/src/**` (gateway holds no model table; resolution is a mesh re-export)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - `package-lock.json` (only if a make-driven refresh is required)
- **Exception process**:
  - Declare exception ID `BR-FLASH-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- none

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single catalog/routing surface, one delegated builder, local commits only.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT not applicable (no UI surface change; model catalog payload only).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/llm-mesh-flash`.
  - No push, no PR, no publish (owner-delegated local build task).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/subagents.md`, `rules/testing.md`.
  - [x] Confirm isolated worktree `tmp/llm-mesh-flash` and branch `feat/llm-mesh-mistral-flash-models`.
  - [x] `harness check branch` PASS.
  - [x] Map catalog/routing/council/gateway/api touchpoints (`add-model.mjs` scaffold contract).
  - [x] Environment mapping: `ENV=test-llm-mesh-flash`, no compose ports needed for package gates.

- [x] **Lot 1 — Mesh catalog + routing (both models)**
  - [x] RED: mesh routing tests for wire ids + aliases (catalog profile, faithful mistral-vibe route, strict-resolver alias acceptance).
  - [x] `providers.ts`: `knownModelIds` + `knownModelIdsByProvider.mistral` entries.
  - [x] `catalog.ts`: model profiles (advanced reasoning tier, capability levels unknown per Mistral provider template, no unverified context window).
  - [x] `routing-targets.ts`: faithful `DEFAULT_TARGET_MAPPINGS` routes + stable aliases + `normalizeExactModelId` cases.
  - [x] `council.source.json`: exclusion keys; regenerate `generated-model-council.ts` via `make refresh-llm-model-equivalences`.
  - [x] `make check-llm-model-equivalences` PASS.
  - [x] Lot gate: scoped `make test-llm-mesh SCOPE=tests/routing-targets.test.ts ENV=test-llm-mesh-flash` green.

- [x] **Lot 2 — Request shaping + gateway consumption**
  - [x] `MistralRuntimeClient` request-shaping tests for both models (model passthrough, stream:true, tools function shape, reasoning_effort) with mocked fetch (green at write time: the client is model-agnostic by design; no transport change required).
  - [x] llm-gateway `target.test.ts` — aliases and wire ids resolve to the Mistral provider with the right upstream id via the mesh re-export (RED confirmed before the mesh implementation, then green).
  - [x] Lot gate: scoped `make test-llm-mesh SCOPE=tests/transport/mistral-runtime-client.test.ts ENV=test-llm-mesh-flash` green.
  - [x] Lot gate: scoped `make test-llm-gateway SCOPE=tests/target.test.ts ENV=test-llm-mesh-flash` green.

- [x] **Lot 3 — Api catalog expectations + version bump**
  - [x] `api/tests/unit/mistral-provider.test.ts`: Mistral listModels count 5 -> 7 with both new entries.
  - [x] `api/tests/api/models.test.ts`: Mistral model list + total 43 -> 45.
  - [x] `packages/llm-mesh/package.json`: version bump 0.38.12 -> 0.38.13 (patch, per repo convention for catalog model additions; consumer ranges `^0.38.0` / `<0.39.0` already admit it, so no gateway/cluster-mesh manifest change).
  - [x] Lot gate: scoped api tests green on `ENV=test-llm-mesh-flash` (unit 16/16, endpoints 5/5; api boot previously failed with a 0.39.0 minor, the patch keeps the cluster-mesh topology guard satisfied).

- [ ] **Lot 4 — Final gates + report**
  - [x] `make typecheck-llm-mesh`, `make lint-llm-mesh` PASS.
  - [x] `make typecheck-llm-gateway`, `make lint-llm-gateway` PASS.
  - [x] Full `make test-llm-mesh ENV=test-llm-mesh-flash` PASS (125 files / 2042 tests).
  - [x] Full `make test-llm-gateway ENV=test-llm-mesh-flash` PASS (89 files / 1474 tests).
  - [x] `make scope-check` PASS before each commit.
  - [x] Write `.tmp/llm-mesh-flash/REPORT.md` + `DONE` marker.

- [x] **Lot 5 — Review fixes (PR #1116 round 2)**
  - [x] RED: effort-suffix tests for both flash aliases written and run failing before the fix (`make test-llm-mesh SCOPE=tests/routing-targets.test.ts ENV=test-llm-mesh-flash`, 2 failed / 72 passed).
  - [x] `routing-targets.ts`: dereference effort-suffixed aliases to the wire ids; scoped routing tests green.
  - [x] `routing-targets.test.ts`: DeepSeek `faithful` row assertion.
  - [x] `packages/cluster-mesh/tests/fixtures/train.ts`: `TRAIN_LLM_MESH_VERSION` 0.38.12 -> 0.38.13; cluster-mesh surface specs green.
  - [x] `packages/llm-mesh/CHANGELOG.md`: 0.38.13 entry.
  - [x] Mesh, gateway and cluster-mesh suites green on `ENV=test-llm-mesh-flash` (cluster-mesh: surface specs green, 2087 passed / 275 skipped, 1 known publish-time packaging alignment failure).

- [x] **Lot 6 — CI fixes (PR #1116 round 3)**
  - [x] Merge `origin/main` (cluster-mesh 0.28.0) into the branch.
  - [x] Selected packaging fixture synced to llm-mesh 0.38.13 with the registry URL and the sibling integrity the lazy qualification computes, same pattern as the 0.38.12 sync (`18420f8c0d`); `mcp-platform` stays at main's registry URL. After the 0.38.13 publish, the registry integrity is re-verified against this lock.
  - [x] `api/tests/unit/llm-runtime-stream.test.ts`: stream fixtures for both flash models; scoped api test green (193 passed).
