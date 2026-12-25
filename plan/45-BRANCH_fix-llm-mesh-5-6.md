# Feature: add claude-opus-5-6 and claude-sonnet-5-6 to the llm-mesh model registry

## Objective
- [x] Add `claude-opus-5-6` and `claude-sonnet-5-6` to `@sentropic/llm-mesh` known model ids, provider model map, and catalog profiles, with tests.
- [ ] One PR; atomic commits under 150 lines each.

## Scope / Guardrails
- [x] Scope limited to `packages/llm-mesh/**`, this branch file, and the approved BR45-EX1/EX2/EX3 paths.
- [ ] Make-only workflow, no direct Docker commands; `DOCKER_CONTEXT=kiri`.
- [ ] Tests on `ENV=test-llm-mesh-56` (never `ENV=dev`); `ENV` is the last argument in every make command.
- [ ] Never `make clean-all`, never force-push, no attribution trailer.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `plan/45-BRANCH_fix-llm-mesh-5-6.md`
  - `packages/llm-mesh/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `BRANCH.md` (root, owned by another merged branch)
  - `packages/cluster-mesh/**`
  - `packages/llm-gateway/**`
  - `api/**`, `ui/**`
- **Conditional Paths**: none without a declared `BR45-EXn` exception (reason, impact, rollback).

## Feedback Loop
- Agent states: `blocked` / `deferred` / `cancelled` / `attention`.
- Conductor or human answers: `clarification` / `acknowledge` / `refuse`.
- [x] **BR45-EX1** (approved, conductor answer to BR45-Q1: option A): `scripts/llm-model-equivalences/council.source.json`. Reason: two exclusions, then `make refresh-llm-model-equivalences`. Impact: council digest. Rollback: revert and regenerate.
- [x] **BR45-EX2** (approved, conductor answer to BR45-Q1: option A): `api/tests/api/models.test.ts`. Reason: two ids and total 52. Impact: test only. Rollback: revert.
- [x] **BR45-EX3** (approved, conductor answer to BR45-Q1: option A): `package-lock.json` through `make lock-root`. Reason: llm-mesh 0.38.21, a patch like 0.38.18 to 0.38.20 (0.39.0 leaves the gateway and cluster-mesh ranges). Impact: workspace version metadata. Rollback: revert.
- [ ] **BR45-Q2** — `attention`, non-blocking. Claude 5.5 ids are gateway alias-only by owner rule. The 5.6 ids mirror `claude-opus-5` / `claude-sonnet-5` as requested: listed products with one faithful `claude-code` target, no Muse/Codex/Cloud/GLM fallback and no effort-suffixed launch alias. Confirm or give a mapping.
- [ ] **BR45-Q3** — `attention`, non-blocking. Anthropic documentation (web search summary, 2026-12-22, platform.claude.com/docs/en/models/overview) gives both ids, 1M context and 128K max output. The mirrored base profiles declare no limits, so none is declared here. Confirm or request explicit limits.
- [ ] **BR45-Q4** — `attention`, not caused by this branch. On this host 5 tests in `packages/llm-mesh/tests/node` (`agy-token-reader` 1, `claude-code-cli-runner` 4) fail identically on a clean copy of a93c1d44e6; the container reports `kill EACCES`. CI result unknown.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single package, single CI cycle)
- [ ] **Multi-branch**
- Rationale: one orthogonal library change in `packages/llm-mesh`.

## UAT Management
- Not applicable (no UI runtime changes; model registry only).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`; verify branch `fix/llm-mesh-5-6`.
  - [x] Commit this branch file with the first commit.
- [x] **Lot 1 — Registry**: `providers.ts` `knownModelIds` + `modelsByProvider.anthropic`.
- [x] **Lot 2 — Catalog**: `ModelProfile` entries for both models (mirror `claude-opus-5` / `claude-sonnet-5`).
- [x] **Lot 3 — Sweep** other hardcoded model lists in `packages/llm-mesh/src` and update consistently.
  - [x] `routing-targets.ts`: faithful `claude-code` targets for both ids.
  - [x] `local-account-transport-service.ts`: no change; its fixed list is Cloud Code only, anthropic accounts derive from the catalog.
  - [x] `generated-model-council.ts`: both ids excluded in `council.source.json` (BR45-EX1), regenerated through `make refresh-llm-model-equivalences`.
- [ ] **Lot 4 — Validation & PR**: scoped typecheck/lint/tests, push branch, open PR.
  - [x] `make typecheck-llm-mesh ENV=test-llm-mesh-56` and `make lint-llm-mesh ENV=test-llm-mesh-56` green.
  - [x] `make test-llm-mesh ENV=test-llm-mesh-56`: all 138 files accounted for (full run plus scoped batches, this host crashes the forks pool with `kill EACCES` mid-run); only the 5 BR45-Q4 host failures are red, council tests green.
  - [ ] `api/tests/api/models.test.ts` through its make target: not run locally — the test stack build was interrupted on this host (buildkit exited during `make up-api-test`); total 52 verified by reading the `provider-runtime.ts` filter and the alias-only set. Awaiting CI.
  - [x] Version bump to 0.38.21, changelog and root lock (BR45-EX3); push and PR in this lot.
