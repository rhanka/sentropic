# Feature: host the Pages v1 and remote databases on the tenant PostgreSQL instance

## Objective
- [x] Raise the postgres volume to 5Gi in preprod then prod, with the operator runbook for an immutable claim template.
- [x] Add a one-shot, idempotent Job that creates the `pages`, `pages_rehearsal` and `remote` databases with their owner roles and locked-down ACLs.
- [x] Dump `app`, `pages` and `remote` in the nightly backup, each into its own `<db>/<ts>.sql.gz` object.

## Scope / Guardrails
- [x] Work only in the `tmp/pg-shared` worktree on `feat/preprod-pg-shared-app-dbs`; pass `ENV=test-pg-shared` as the last Make argument.
- [x] Never deploy, never touch the cluster, never `kubectl` against a cluster; render and gate only.
- [x] Never commit credential material: the Job reads every password from a Secret by name.
- [x] Keep the change minimal and replaceable: the target is a database namespace per environment, administered by the platform package.
- [x] No migration in `api/drizzle/*.sql`; the application schemas are out of scope.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `deploy/k8s/base/**`
  - `deploy/k8s/overlays/preprod/**`
  - `deploy/k8s/overlays/prod/**`
  - `deploy/k8s/README.md`
  - `docs/runbooks/**`
  - `deploy/ci/artifact-content/**`
  - `deploy/ci/preprod-a4/**`
  - `Makefile`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `api/drizzle/*.sql`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `deploy/ci/idp-identity-sync/**` (the selftest that pins the pgbackup job shape)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] `attention`: making the backup layout `<db>/<ts>.sql.gz` now also for `app` changes the restore target, which pins `^pg/<ts>.sql.gz` in the Makefile guard and the isolation selftest.
  - [x] `clarification`: `make k8s-pgbackup-restore` also counts as touching the cluster, so the brief's Job/backup change lands without it; the restore ACL SQL and the pinned guard are pooled for that change (see `REPORT.md`).
- [x] `BR0-EX1` (`deploy/ci/idp-identity-sync/idp-sync.selftest.mjs`, conditional path):
  - Reason: the brief requires updating the CI selftest that pins the old pgbackup shape.
  - Impact: one additive `check()` in an existing file, rendered-overlay assertions only; no Makefile, workflow or runner change.
  - Rollback: revert the commit; the assertion is additive and nothing imports it.

## AI Flaky tests
- [x] No AI test in scope: the gates below render manifests and run local selftests only.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** (one overlay change, corrected before review; single final gate cycle)
- Rationale: the preprod and prod overlay decision is orthogonal to nothing, and the Job is shared by both tiers.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI surface in this branch: qualification is the rendered manifest plus the local gates.
- [x] UAT is the conductor's post-deploy check of preprod, then prod (out of this branch: no deploy here).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the worktree branch `feat/preprod-pg-shared-app-dbs`.
  - [x] Read `deploy/k8s/base/20-postgres.yaml`, `70-pgbackup-cronjob.yaml`, both overlay patches, `deploy/k8s/README.md`.
  - [x] Confirm the cluster's storage class allows volume expansion: not verifiable without cluster access, so the runbook documents both paths.
  - [x] Inventory the gates that render the overlays and pin the job shape.
  - [x] Confirm command style: `make ... ENV=test-pg-shared` with `ENV` last.

- [x] **Lot 1 — Volume (preprod, then prod)**
  - [x] Patch `overlays/preprod/patch-postgres-storageclass.yaml` to 5Gi.
  - [x] Commit the preprod overlay with the operator runbook `docs/runbooks/postgres-volume-expansion.md`.
  - [x] Patch `overlays/prod/patch-postgres-storageclass.yaml` to 5Gi.
  - [x] Commit the prod overlay.

- [x] **Lot 2 — Databases and roles**
  - [x] Add `deploy/k8s/base/45-postgres-app-dbs-job.yaml`: one-shot idempotent SQL, owners `pages_app` / `pages_rehearsal` / `remote_app`, `REVOKE ALL ... FROM PUBLIC`, `GRANT CONNECT` to the owner only.
  - [x] Add `allow-postgres-app-dbs-to-postgres` to `15-networkpolicy.yaml` and the resource to `base/kustomization.yaml`.
  - [x] Name the Secret keys in `deploy/k8s/README.md` for the operator.
  - [x] Commit the Job lot.

- [x] **Lot 3 — Backup**
  - [x] Dump `app`, `pages` and `remote` into `<db>/<ts>.sql.gz`; `pages_rehearsal` excluded; any dump failure fails the Job.
  - [x] Keep `k8s-pgbackup-restore` and its pinned guard on the `app` layout (out of scope: cluster-touching).
  - [x] Commit the backup lot.

- [x] **Lot 4 — Gates**
  - [x] `make test-artifact-content-manifests ENV=test-pg-shared` — exit 0, 327 tests pass, 226 PASS lines.
  - [x] `make test-t3-template-diff ENV=test-pg-shared` — exit 0.
  - [x] `make test-idp-sync-selftest ENV=test-pg-shared` — exit 0, the two new pgbackup assertions pass in both tiers.
  - [x] `make test-artifact-data-guard ENV=test-pg-shared` — exit 0, no artifact finding on the new SQL.
  - [x] `make check-image-registry ENV=test-pg-shared` — exit 0, and an explicit `kustomize` render of both overlays.
  - [x] `make scope-check ENV=test-pg-shared` before each commit.

- [x] **Lot N — Final validation**
  - [x] Open the pull request with this file as the body; do not merge.
  - [ ] Commit the removal of `BRANCH.md` before review, as the merge checklist requires.
