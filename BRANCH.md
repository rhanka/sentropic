# Feature: Port Gemini 4 Helium (gemini-4-helium) and Cloud Code alias (gemini-helium) in @sentropic/llm-mesh

## Objective
- [x] Add `gemini:gemini-4-helium` (label `Gemini 4 Helium`) to `@sentropic/llm-mesh` (`0.38.20`) so both the direct Gemini API (`createLlmMesh` + `GeminiAdapter`, matching Google's `models/gemini-4-helium`) and the Cloud Code / agy transport (catalogue wire ids `gemini-helium-{low,medium,high,xhigh}`) work seamlessly without removing `gemini-4-hydrogen` or touching Mistral 5 Nano (`0.38.19`).

## Scope / Guardrails
- [x] Decision (recorded per owner requirement 2026-12-19): canonical catalog profile is `providerId: 'gemini'`, `modelId: 'gemini-4-helium'`, `label: 'Gemini 4 Helium'` (single catalog entry, matching `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-neon`). `gemini-helium` becomes a routing alias of `gemini-4-helium` in `routing-targets.ts` (following the `GLM_FLASH_ALIAS` / `DEEPSEEK_FLASH_ALIAS` / `MISTRAL_5_FLASH_DATED_ALIAS` precedent) and the Cloud Code wire base id inside `CloudCodeRuntimeClient` (`CLOUD_CODE_WIRE_MODEL_ALIASES`), so both `gemini-4-helium` and `gemini-helium` (with or without effort suffixes) resolve cleanly on Cloud Code while `gemini:gemini-4-helium` passes `createLlmMesh` + `GeminiAdapter` for direct API keys.
- [x] Pricing: left unset because no verified Gemini 4 Helium pricing source exists in this repository.
- [x] No `claude-*` alias row is repointed; `gemini-4-hydrogen` stays intact; Mistral 5 Nano (`0.38.19`) is untouched.
- [x] Keep version at `0.38.20` (`origin/main` is `0.38.19`).
- [x] All commands via `make` targets with `DOCKER_CONTEXT=kiri`, `ENV` last; no direct docker/npm/python.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/llm-mesh/src/**`
  - `packages/llm-mesh/tests/**`
  - `packages/llm-mesh/package.json`
  - `packages/llm-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `scripts/llm-model-equivalences/council.source.json`
  - `api/tests/api/models.test.ts`
  - `api/tests/unit/llm-runtime-stream.test.ts`
  - `package-lock.json`
  - `api/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] No forbidden or conditional paths touched; no `BRxx-EXn` exception required.

## Feedback Loop
- [x] `clarification`: Owner requirement (2026-12-19 ~19:4x, relayed by cv session): direct Gemini API key probe on `0.38.13` returned `Model not found: gemini:gemini-4-helium`; Google lists `models/gemini-4-helium` next to hydrogen/argon/carbon/neon. Made `gemini-4-helium` the canonical catalog entry and kept `gemini-helium` as both a routing alias and the Cloud Code wire base id.
- [x] `attention`: Previous PR #1291 CI failure in `security-sast-sca` (run `50548399793`, job `156011394610`) was a transient Docker Hub 502 Bad Gateway pulling `node:24-bookworm-slim` during `make ci-security-join`, unrelated to branch changes.
- [x] `clarification`: Live Cloud Code / direct API probe cannot run without real credentials in this sandbox if absent; report probe status honestly in the final message.

## AI Flaky tests
- [x] Deterministic unit tests only; no live AI calls in CI suites.

## Orchestration Mode (AI-selected)
- [x] Mono-branch on `feat/llm-mesh-gemini-helium` (PR #1291), keeping all changes inside the existing PR.

## UAT Management (in orchestration context)
- [x] Library/catalog lot only; no UI changes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & decision**
  - [x] Inspect git status, PR #1291 diff, CI failures, and `gemini-4-hydrogen` / alias precedents.
  - [x] Record `gemini-4-helium` canonical + `gemini-helium` alias/wire decision in `BRANCH.md`.
- [x] **Lot 1 — Canonical catalog, routing alias, and Cloud Code wire mapping**
  - [x] Update `packages/llm-mesh/src/catalog.ts`, `providers.ts`, `routing-targets.ts`, `service/local-account-transport-service.ts`, `transport/cloud-code-runtime-client.ts`, `CHANGELOG.md`, and `scripts/llm-model-equivalences/council.source.json`.
  - [x] Regenerate `packages/llm-mesh/src/generated-model-council.ts` via `make refresh-llm-model-equivalences`.
- [x] **Lot 2 — Tests on both routes**
  - [x] Update existing `llm-mesh` and `api` test projections for `gemini-4-helium`.
  - [x] Add direct Gemini API key test (`createLlmMesh` + `GeminiAdapter` with `gemini:gemini-4-helium`).
  - [x] Add Cloud Code route tests for both `gemini-4-helium` and `gemini-helium` alias (`gemini-helium-{low,medium,high,xhigh}`).
- [x] **Lot 3 — Verification, lock integrity, and PR finalization**
  - [x] Run `check-llm-model-equivalences`, `typecheck-llm-mesh`, `lint-llm-mesh`, `test-llm-mesh` (`138/138`, `2289/2289`), `pack-llm-mesh`, and `test-llm-gateway SCOPE=tests/target.test.ts` on `DOCKER_CONTEXT=kiri`.
  - [x] Refresh `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` integrity (`sha512-hrL80Z3qeb7ZFQgaSJ2GNmupdecXvdoQH0wlGn1gzoeCWo0qNwnmnHeWpQf8RsEt+GkJ4XpQyqf4rDp+lE8tWA==`, `sha256=7355e6692c0c5e2058bdd90256049f7889e5f446cfeceeba784f266b4302849e`).
  - [x] Run `make scope-check`, commit atomically via `make commit`, push to PR #1291, monitor CI, and clean up `node_modules`.
