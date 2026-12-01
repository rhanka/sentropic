# Feature: NER prep S00 + S01a (offline runner + service inventory)

## Objective
- Open NER preparation lots S00 (pinned network-denied offline runner) and S01a (service inventory + descriptor digest), inventory only, no v1 implementation.

## Scope / Guardrails
- Scope limited to NER prep lots S00 and S01a.
- One migration max in `api/drizzle/*.sql` (not applicable, none planned).
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development must happen in isolated worktree `tmp/ner-prep` (even for one active branch).
- Automated test campaigns must run on dedicated environments (`ENV=test-ner`), never on root `dev`.
- UAT qualification branch/worktree must be commit-identical to the branch under qualification (same HEAD SHA; no extra commits before sign-off). If subtree/sync is used, record source and target SHAs in `BRANCH.md`.
- In every `make` command, `ENV=test-ner` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/llm-mesh/ner.mk`
  - `packages/llm-mesh/tests/ner/**`
  - `packages/llm-mesh/src/ner/**` (inventory only, no v1 impl)
  - `tests/ner/**` (if applicable)
  - `packages/llm-mesh/package.json` + `packages/llm-mesh/CHANGELOG.md` + `package-lock.json` (semver-bump companions only: version + changelog entry + lockfile sync for `packages/llm-mesh/src/**` change, CI `enforce-package-bump` mandatory per `rules/workflow.md → Package Publication`)
  - `packages/llm-mesh/tests/decision-public-surface.test.ts` (one-line companion only: hardcoded `pkg.version` assertion updated 0.38.11 → 0.38.12 to match the mandatory bump; no other change)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` + `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (release-train bump companions: train-sibling pin + frozen `selected` lock entry for `@sentropic/llm-mesh` 0.38.12 with registry URL + verified sibling integrity, same as prior bump commits)
  - `packages/cluster-mesh/tests/fixtures/train.ts` (one-line companion only: `TRAIN_LLM_MESH_VERSION` 0.38.11 → 0.38.12 to match the mandatory bump, same as prior bump commits; no other change)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - root `Makefile` (prefer dedicated include, avoid editing)
- **Exception process**:
  - Declare exception ID `BR-NER-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- `attention`: scope exception `BR-NER-EX1` declared BEFORE any root `Makefile` edit.
  - `clarification`: conditional path is root `Makefile` (one include line only, registration of `packages/llm-mesh/ner.mk`).
  - `clarification`: rationale is prefer dedicated `packages/llm-mesh/ner.mk` include per r5:244 (`test-ner-offline` owned by S00) and r6 EX3/EX4 (gate offline execution via scoped rules, keep root Makefiles outside this work).
  - `clarification`: impact is test orchestration only (new lane entry point, no existing target changed).
  - `clarification`: rollback is remove the include line from root `Makefile` together with `packages/llm-mesh/ner.mk`.
  - `acknowledge`: no root `Makefile` edit performed yet; direct include invocation (`make -f Makefile -f packages/llm-mesh/ner.mk test-ner-offline ENV=test-ner`) preferred first.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: <Why this mode is selected>

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- UAT checkpoints must be listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/ner-prep`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`~/src/sentropic`, `ENV=dev`).
  - Switch back to `tmp/ner-prep` after UAT.

## Plan / Todo (lot-based)
- [x] **Lot S00 — Pinned network-denied offline runner**
  - [x] Add `packages/llm-mesh/ner.mk` with `test-ner-offline` target (pinned, network-denied, verified read-only fixture mounts).
  - [x] Red witness first: a missing pin or network-requiring fixture fails.
  - [x] Lot gate:
    - [x] `make -f Makefile -f packages/llm-mesh/ner.mk test-ner-offline ENV=test-ner`
    - [x] `make scope-check ENV=test-ner` before commit
- [x] **Lot S01a — Service inventory + descriptor digest**
  - [x] Add NER service inventory under `packages/llm-mesh/src/ner/**` (inventory only, no v1 impl).
  - [x] Add descriptor digest with failing witness: a NER ref cannot resolve as a model or route.
  - [x] Add `packages/llm-mesh/tests/ner/catalog.test.ts`.
  - [x] Lot gate:
    - [x] `make test-llm-mesh SCOPE=tests/ner/catalog.test.ts ENV=test-ner`
    - [x] `make scope-check ENV=test-ner` before commit
- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [ ] Retest S00 gate (`make -f Makefile -f packages/llm-mesh/ner.mk test-ner-offline ENV=test-ner`)
  - [ ] Retest S01a gate (`make test-llm-mesh SCOPE=tests/ner/catalog.test.ts ENV=test-ner`)
  - [ ] Retest AI flaky tests (non-blocking only under acceptance rule) and document pass/fail signatures in `BRANCH.md`
  - [ ] Record explicit user sign-off if any AI flaky test is accepted
  - [x] Bumped affected `packages/<pkg>/package.json` version (semver) for every package whose `src/**` changed in this branch — enforced by CI `enforce-package-bump`. See `rules/workflow.md → Package Publication`. (`@sentropic/llm-mesh` 0.38.11 → 0.38.12, patch: inventory-only, no public surface change; published npm version verified 0.38.11.)
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK`, commit removal of `BRANCH.md`, push, and merge.

## Environment Mapping
- `API_PORT=9797`, `UI_PORT=5997`, `MAILDEV_UI_PORT=1897`, `ENV=test-ner` (`ENV` last, never `dev`, never `clean-all`).
