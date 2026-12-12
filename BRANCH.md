# Feature: Pages M0 feasibility gate

## Objective
- Produce M0 evidence (F1-F5) for the Pages migration design; no functional code.

## Scope / Guardrails
- Scope limited to the paths below, including the exceptions documented in the Feedback Loop.
- Make-only workflow, no direct Docker commands (probe run deviation recorded in M0 report).
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- Branch development in isolated worktree `tmp/pages-m0`; automated tests use `ENV=test-pages-m0`, never `dev`.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `probes/pages-m0/**`
  - `BRANCH.md`
  - `Makefile` (BR01-EX1)
  - `packages/**` (BR01-EX1)
  - `docker-compose.pages-test.yml` (BR01-EX4 exception to the forbidden Compose glob)
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `api/**`
  - `apps/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/ci.yml` (BR01-EX2)
  - `package-lock.json` (BR01-EX5)
  - `scripts/ci/tool-locks.json` (BR01-EX5)

## Feedback Loop
- [x] M0 probes and report only; no push.
- [x] **BR01-EX1 (forbidden `Makefile` + `packages/**`)** `acknowledge` — **GRANTED** by the M1c review lane brief ("Makefile and compose edits only within the BRANCH.md exceptions already declared (BR01-EX1 and any other listed)"). Reason: the Pages payload is `packages/pages/**` and its gates are root Make targets. Impact: `build/typecheck/lint/test-pages`, `test-pages-workspace`, `test-pages-db`, plus the hermetic jose matrix inside the oauth-verify/mcp-auth gates. Rollback: revert the commit series; no shipped runtime path reads these targets.
- [x] **BR01-EX2 (`.github/workflows/ci.yml`) — ratified by the owner on 2026-12-11.** Rationale: review fix 6 requires CI to enforce the Pages checks, including DB integration and cleanup. Impact: the `pages` change filter selects `validate-pages`, which runs static checks, the workspace gate and the DB suites. The `ci-gate` job depends on and evaluates `validate-pages`. Rollback: remove the Pages filter and output, the validation job and its `ci-gate` wiring together.
- [x] **BR01-EX3 (`scripts/ci/**` classification) — withdrawn.** Rationale: the jose installation assertion lives at `packages/mcp-auth/scripts/resolved-installation.mjs` under EX1. Impact: no broad scope grant for `scripts/ci/**`. EX5 covers the single catalog file. Rollback: no classification change to revert. Restoring the removed helper at `scripts/ci/resolved-tool-version.mjs` would require a new exception.
- [x] **BR01-EX4 (`docker-compose.pages-test.yml`) — ratified by the owner on 2026-12-11.** Rationale: use a standalone topology so the DB gate can verify its full cleanup target without loading the shared stack. Preserve the test-only durability settings introduced in `a580fc632b` to avoid checkpoint stalls in the comments suites. Impact: one internal Postgres service with a project-owned data volume and network under `<test-env>-pages-db`. Rollback: revert the Compose file and its Pages Make and guard wiring together. Disable the two DB gate entry points if the standalone topology must be removed before a verified replacement is available.
- [x] **BR01-EX5 (`package-lock.json`, `scripts/ci/tool-locks.json`) — ratified by the owner on 2026-12-11.** Rationale: the root lock models hoisted jose 5 and Pages-local jose 6 (`e8af0689c1`, `15c2cc5dd2`). The locked-tools catalog supplies the jose 6.2.18 auth test matrix profile (`f329458673`). Impact: the root install resolves the topology exercised by the workspace gate, and auth tooling can install the pinned jose 6 profile. Rollback: restore the previous jose constraints and regenerate the root lock and affected tool profile through the lock-authoring targets. Verify that the root dependency graph and auth gates agree with the restored pins.
- [x] Owner ratifies EX2, EX4 and EX5 and commits the branch contract. EX3 grants no paths.
