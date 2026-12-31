# Feature: Claude Code token count and the Claude 5.6 models

## Objective
- [x] Count the cached prompt of a Claude Code run, and list Claude Opus 5.6 and Claude Sonnet 5.6.

## Scope / Guardrails
- [x] Make-only workflow, `ENV` last, no migration, no new dependency. All new text in English.
- [x] The gateway routes stay as they are: the two new models are reached through an explicit seat only, as the 5.5 family.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `package-lock.json`, `api/package-lock.json`
  - [x] `packages/llm-mesh/**`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - [x] `packages/cluster-mesh/tests/fixtures/train.ts`
  - [x] `scripts/llm-model-equivalences/council.source.json`
  - [x] `api/tests/unit/decision-runtime-selection.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.github/workflows/**`

## Feedback Loop
- [x] No exception.

## Plan / Todo (lot-based)
- [x] **Lot 1**: input tokens hold the new, written and cached parts of the prompt.
- [x] **Lot 2**: catalogue rows with the documented limits and efforts.
- [ ] **Final gates**: `validate-llm-mesh`, API unit tests, then npm 0.38.23 with the owner's agreement.
