# feat(llm-mesh): add Mistral 5 Flash and Nano to the catalog

## Objective
- [x] Declare `mistral-5-flash` and `mistral-5-nano` (provider `mistral`) with the dated aliases `mistral-5-0-flash` and `mistral-5-0-nano`.

## Scope / Guardrails
- [x] Follow the existing Mistral catalog and alias patterns. Leave unknown capabilities omitted and mark them UNVERIFIED. No provider network calls.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package-lock.json`
  - `api/package-lock.json`
  - `api/tests/api/models.test.ts`
  - `api/tests/unit/mistral-provider.test.ts`
  - `api/tests/unit/llm-runtime-stream.test.ts`
  - `packages/llm-mesh/package.json`
  - `packages/llm-mesh/CHANGELOG.md`
  - `packages/llm-mesh/src/catalog.ts`
  - `packages/llm-mesh/src/providers.ts`
  - `packages/llm-mesh/src/routing-targets.ts`
  - `packages/llm-mesh/src/generated-model-council.ts`
  - `packages/llm-mesh/tests/routing-targets.test.ts`
  - `packages/llm-mesh/tests/equivalence-council.test.ts`
  - `packages/llm-mesh/tests/decision-public-surface.test.ts`
  - `packages/llm-mesh/tests/transport/mistral-runtime-client.test.ts`
  - `packages/llm-gateway/tests/target.test.ts`
  - `scripts/llm-model-equivalences/council.source.json`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/llm-mesh/src/node/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- [x] The three cluster-mesh train fixtures follow the llm-mesh 0.38.19 bump. The final version is set at merge time after the #1264 and #1265 queue order is decided.

## AI Flaky tests
- [x] No exceptions.

## Orchestration Mode (AI-selected)
- [x] Mono-branch.

## UAT Management
- [x] Verify catalog, routing and alias resolution with unit tests. No UI or CLI changes.

## Plan / Todo (lot-based)
- [x] Add the catalog profiles, provider registries, faithful routes, dated aliases and council exclusions.
- [x] Pin the profiles, routes, aliases and council exclusions in llm-mesh and API tests.
- [x] Bump llm-mesh to 0.38.19 provisionally and refresh the workspace locks and cluster-mesh train fixtures.
- [ ] Refresh the selected lock integrity from this PR's guarded llm-mesh candidate.
