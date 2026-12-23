# Feature: add claude-opus-5-6 and claude-sonnet-5-6 to the llm-mesh model registry

## Objective
- [ ] Add `claude-opus-5-6` and `claude-sonnet-5-6` to `@sentropic/llm-mesh` known model ids, provider model map, and catalog profiles, with tests.
- [ ] One PR; atomic commits under 150 lines each.

## Scope / Guardrails
- [ ] Scope limited to `packages/llm-mesh/**` and this branch file.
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
- [ ] **BR45-Q1** — `blocked`, owner: conductor. A catalog addition cannot be green inside the Allowed Paths.
  - Evidence 1: `packages/llm-mesh/tests/equivalence-council.test.ts` fails 2 of 7 with `model must be classified exactly once` for both ids. The source is `scripts/llm-model-equivalences/council.source.json` (not allowed); `generated-model-council.ts` must never be hand-edited and CI runs `check-llm-model-equivalences`.
  - Evidence 2 (by reading, not run): `api/tests/api/models.test.ts` pins the exact anthropic list and a total of 50; both ids pass the filter at `api/src/services/provider-runtime.ts:111`, so 52 is expected. `api/**` is forbidden.
  - Evidence 3: the mandatory `packages/llm-mesh/package.json` version bump goes with root `package-lock.json` (not allowed). Bump not done.
  - Option A (recommended): approve BR45-EX1, BR45-EX2 and BR45-EX3.
  - Option B: approve BR45-EX1 and BR45-EX3 only; another lane updates the API contract test, API CI stays red until then.
  - Option C: add the ids to `providers.ts` only. Not recommended: known ids without a profile.
- [ ] **BR45-EX1** (proposed, not approved): `scripts/llm-model-equivalences/council.source.json`. Reason: two exclusions, then `make refresh-llm-model-equivalences`. Impact: council digest. Rollback: revert and regenerate.
- [ ] **BR45-EX2** (proposed, not approved): `api/tests/api/models.test.ts`. Reason: two ids and total 52. Impact: test only. Rollback: revert.
- [ ] **BR45-EX3** (proposed, not approved): `package-lock.json` through `make lock-root`. Reason: llm-mesh 0.38.21, a patch like 0.38.18 to 0.38.20 (0.39.0 leaves the gateway and cluster-mesh ranges). Impact: workspace version metadata. Rollback: revert.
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
- [ ] **Lot 3 — Sweep** other hardcoded model lists in `packages/llm-mesh/src` and update consistently.
  - [x] `routing-targets.ts`: faithful `claude-code` targets for both ids.
  - [x] `local-account-transport-service.ts`: no change; its fixed list is Cloud Code only, anthropic accounts derive from the catalog.
  - [ ] `generated-model-council.ts`: blocked by BR45-EX1.
- [ ] **Lot 4 — Validation & PR**: scoped typecheck/lint/tests, push branch, open PR.
  - [x] `make typecheck-llm-mesh ENV=test-llm-mesh-56` and `make lint-llm-mesh ENV=test-llm-mesh-56` green.
  - [ ] `make test-llm-mesh ENV=test-llm-mesh-56`: all 138 files run by `SCOPE`; 2 council tests red (BR45-Q1), 5 host failures (BR45-Q4).
  - [ ] Version bump, changelog, push and PR: waiting for BR45-Q1.
