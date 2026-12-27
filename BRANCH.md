# Feature: LLM Mesh reasoning levels

## Objective

- [x] Define model-specific reasoning metadata and prepare llm-mesh 0.38.23.

## Scope / Guardrails

- [x] Work in `tmp/mesh-levels` on `feat/llm-mesh-reasoning-levels`.
- [x] Use `ENV=test-mesh-levels` for Make checks, one container at a time and above 42,000 MB free on `/home`.
- [x] Keep changes in English and use public documentation for the evidence audit.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `.h2a/REPORT-LEVELS.md`
  - [x] `packages/llm-mesh/**`
  - [x] `scripts/llm-model-equivalences/council.source.json`
  - [x] `spec/SPEC_EVOL_LLM_MESH_GATEWAY_ROUTING.md`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `packages/cluster-mesh/tests/fixtures/train.ts`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - [x] `scripts/ci/publishable-ci-wiring.test.mjs`
  - [x] `Makefile`
  - [x] `.github/workflows/ci.yml`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [x] `BR01-EX1`: Update the exact llm-mesh qualification pins in Make and CI for 0.38.23. The impact is limited to the release inputs and matching guard fixtures. Roll back with the package version.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify the branch with Harness and confirm the 0.38.22 baseline.
- [x] **Lot 1 — Catalogue and release**
  - [x] Document official evidence for each model and add confirmed mesh efforts and defaults.
  - [x] Add the Claude 5.6 models and launch aliases.
  - [x] Update `facade.test.ts`, `budget-quote.test.ts`, `routing-targets.test.ts`, `transport/claude-code-runtime-client.test.ts`, `transport/mistral-runtime-client.test.ts` and `decision-public-surface.test.ts` under `packages/llm-mesh/tests`.
  - [x] Bump package, changelog, locks and release guard pins.
- [x] **Lot 2 — Final validation**
  - [x] Run `nice -n 19 make typecheck-llm-mesh ENV=test-mesh-levels`.
  - [x] Run `nice -n 19 make test-llm-mesh ENV=test-mesh-levels` with the local AppArmor override after the default container denied child-process signals. 2,310 tests passed.
  - [x] Run the Harness scope check.
