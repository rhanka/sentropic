# Feature: Pages M0 feasibility gate

## Objective
- Produce M0 evidence (F1-F5) for the Pages migration design; no functional code.

## Scope / Guardrails
- Scope limited to `probes/pages-m0/**` and this file.
- Make-only workflow, no direct Docker commands (probe run deviation recorded in M0 report).
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- Branch development in isolated worktree `tmp/pages-m0`; automated tests use `ENV=test-pages-m0`, never `dev`.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `probes/pages-m0/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `packages/**`
  - `api/**`
  - `apps/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`

## Feedback Loop
- [x] M0 probes and report only; no push.
