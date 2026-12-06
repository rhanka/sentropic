# Fix: named dollar-quote in the postgres-app-dbs Job (k8s `$$` expansion)

## Objective
Preprod Job `postgres-app-dbs-v1` (deploy/k8s/base/45-postgres-app-dbs-job.yaml) fails with
`ERROR: syntax error at or near "$"` because Kubernetes expands `$$` to a literal `$` in
container command/args, so `DO $$ ... $$;` reaches psql as `DO $ ... $;`. Replace the bare
`$$` dollar-quote with a named one (`$roles$`) and guard the tree with selftest assertions.

## Scope / Guardrails
- Scope limited to `deploy/k8s/base/45-postgres-app-dbs-job.yaml`, the Job-name references in
  `deploy/k8s/README.md` and `docs/runbooks/postgres-volume-expansion.md`, and
  `deploy/ci/idp-identity-sync/idp-sync.selftest.mjs`.
- `deploy/k8s` is NOT in the default Forbidden list (`Makefile`, `docker-compose*.yml`,
  `.cursor/rules/**`), so no BRxx-EXn exception is needed; the touched paths are declared in
  Allowed Paths below.
- `.sql` files mounted from ConfigMaps keep their `$$`: ConfigMap data is never subject to
  the `$(VAR)` expansion, only container command/args are.
- The file's own BUMP RULE applies: the pod spec changes, so the Job name goes
  `postgres-app-dbs-v1` -> `postgres-app-dbs-v2` in the same commit.
- Make-only workflow; `ENV=test-app-dbs-fix` last on every make command. No kubectl against
  any cluster. All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `deploy/k8s/base/45-postgres-app-dbs-job.yaml`
  - `deploy/k8s/README.md`
  - `docs/runbooks/postgres-volume-expansion.md`
  - `deploy/ci/idp-identity-sync/idp-sync.selftest.mjs`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none

## Feedback Loop
- none

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: single-manifest build fix plus its selftest guards, one test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Fix the Job manifest**
  - [x] Replace `DO $$` / `$$;` with `DO $roles$` / `$roles$;` in `45-postgres-app-dbs-job.yaml`.
  - [x] Bump Job name `postgres-app-dbs-v1` -> `postgres-app-dbs-v2` (BUMP RULE) plus name references.
  - [x] `git add` + `make scope-check` + `make commit`.
- [ ] **Lot 2 — Selftest guards**
  - [x] `idp-sync.selftest.mjs`: assert the named quote `$roles$` and add a check that no
    container command/args under `deploy/k8s` contains `$$`.
  - [ ] Run `make test-idp-sync-selftest ENV=test-app-dbs-fix` (85 PASS, 0 failures), commit, `make scope-check ENV=test-app-dbs-fix`.
- [ ] **Lot 3 — Push, PR, close**
  - [ ] Push `fix/app-dbs-dollar-quote`, open PR (do not merge), remove `BRANCH.md` in the last commit.
