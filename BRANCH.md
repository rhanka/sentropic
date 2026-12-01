# Feature: IdP brand — Sentropic Auth (owner correction 30/11 21:00)

## Objective
Owner correction: top brand line is "Sentropic", product line below is "Auth" (was "SENT / Sentropic ID"); signed-in terminal screen reads "Sentropic Auth".

## Scope / Guardrails
- Scope limited to `apps/auth-idp/web/src/routes/+layout.svelte`, `apps/auth-idp/web/src/routes/auth/signed-in/+page.svelte`, and IdP web/e2e test assertions on the old brand strings.
- One migration max in `api/drizzle/*.sql` (if applicable).
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development must happen in isolated worktree `tmp/idp-brand`.
- Automated test campaigns must run on dedicated environments (`ENV=test-idp-brand`), never on root `dev`.
- UAT qualification branch/worktree must be commit-identical to the branch under qualification (same HEAD SHA; no extra commits before sign-off). If subtree/sync is used, record source and target SHAs in `BRANCH.md`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `apps/auth-idp/web/src/routes/+layout.svelte`
  - `apps/auth-idp/web/src/routes/auth/signed-in/+page.svelte`
  - `apps/auth-idp/web/**` (test assertions on old brand strings only, if any)
  - `e2e/**` (screen smoke assertions on old brand strings only, if any)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `docs/**`, `spec/**` (spec history — do not touch)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop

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
- Rationale: single small brand correction, one commit, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- UAT checkpoints must be listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/idp-brand`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`~/src/sentropic`, `ENV=dev`).
  - Switch back to `tmp/idp-brand` after UAT.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Read the relevant `.mdc` files and `README.md`.
  - [x] Create/confirm isolated worktree `tmp/idp-brand` and run development there.
  - [x] Capture Makefile targets needed for debug/testing.
  - [x] Define environment mapping (`dev`, `test`, `e2e`) and ports for this branch.
  - [x] Confirm command style: `make ... <vars> ENV=<env>` with `ENV` last.
  - [x] Confirm scope and guardrails.
  - [x] Validate scope boundaries (`Allowed/Forbidden/Conditional`) and declare `BRxx-EXn` exceptions if needed.
  - [ ] If the branch is complex, add `spec/BRANCH_SPEC_EVOL.md` (initial draft).

- [x] **Lot 1 — IdP brand change Sentropic / Auth**
  - [x] `apps/auth-idp/web/src/routes/+layout.svelte`: AppChrome brandName="Sentropic" and productName="Auth"; update the comment quoting the old label.
  - [x] `apps/auth-idp/web/src/routes/auth/signed-in/+page.svelte` lines 10-11: "Vous êtes connecté à Sentropic Auth." / "You are signed in to Sentropic Auth."
  - [x] Grep IdP web, its tests and screen smokes (`apps/auth-idp`, `e2e`) for "Sentropic ID" or brandName "SENT" assertions and update them; do not touch docs/spec history.
  - [x] Lot gate:
    - [x] `make typecheck-idp-web` (IdP web as the Makefile provides; no lint/test script exists in apps/auth-idp/web/package.json) + `make build-idp-web`
    - [x] **API tests**
      - [x] No API change (brand strings are web-only) — no API test updates.
      - [x] Sub-lot gate: `make test` N/A — IdP web provides no test target; typecheck + build green.
    - [x] **UI tests (TypeScript only)**
      - [x] No UI TS test asserts the old brand (grep confirmed) — no updates.
      - [x] Sub-lot gate: `make test` N/A — IdP web provides no test target; typecheck + build green (0 errors).
    - [x] **E2E tests**
      - [x] No e2e screen smoke asserts the old brand (grep confirmed; fixture spec-concat.md is spec history, untouched).
    - [ ] Ports for all gates: `API_PORT=9794 UI_PORT=5994 MAILDEV_UI_PORT=1894 ENV=test-idp-brand`

- [ ] **Lot N-2** UAT
  - [ ] Web app (splitted by sublist for each env)
    - [ ] User UAT from root workspace (`~/src/sentropic`, `ENV=dev`)

- [ ] **Lot N-1 — Docs consolidation**
  - [ ] No spec change (brand correction only).

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [ ] Retest UI (cf Lot1, copy checklist)
  - [ ] Retest API (cf Lot1, copy checklist)
  - [ ] Retest e2e (cf lots e2e_groups like in Lot1)
  - [ ] Retest AI flaky tests (non-blocking only under acceptance rule) and document pass/fail signatures in `BRANCH.md`
  - [ ] Record explicit user sign-off if any AI flaky test is accepted
  - [ ] Bumped affected `packages/<pkg>/package.json` version (semver) for every package whose `src/**` changed in this branch — enforced by CI `enforce-package-bump`. No package changed in this branch.
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK`, commit removal of `BRANCH.md`, push, and merge.
