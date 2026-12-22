# Feature: Copy Job of the Pages schemas between two PostgreSQL servers

## Objective
One Kubernetes Job copies the five Pages schemas from the old database to the tier database, or back, and proves that nothing is missing or changed. A difference, a wrong or non-empty target, a missing right or an interruption fails the Job, leaves the source untouched and leaves no unproven copy.

## Scope / Guardrails
- Lane MV-1 of the Pages move (design of 2026-12-21, sections 3.9, 3.11, 3.12, 5.1, 5.4), pull request D.
- The `prod/*` overlays are written and rendered only. No cluster, no kubeconfig and no Secret value is read here.
- PostgreSQL tools of the image that the daily backup Job already uses. No Python, no new image, no new package.
- No password in an argument, a file, a log or an error message.
- Make-only workflow, `DOCKER_CONTEXT=kiri`, `API_PORT=8772 UI_PORT=5172 MAILDEV_UI_PORT=1072`, `ENV=test-pages-data-copy` as the last argument, never `ENV=dev`.
- All new text in English. No attribution trailer. No force-push.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/remote/deploy/k8s/copy/**`
  - `packages/remote/deploy/k8s/db/base/pgbackup-cronjob.yaml`
  - `packages/remote/tests/pages-data-copy-pg.test.ts`, `packages/remote/tests/copy-manifests.test.ts`, `packages/remote/tests/migration-job-pg.test.ts`
  - `packages/remote/Makefile`, `packages/remote/equivalence.json`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `packages/pages/**`, `.github/workflows/**`, `Makefile`, `docker-compose*.yml`, `rules/**`
  - `packages/remote/deploy/k8s/base/**`, `packages/remote/deploy/k8s/overlays/**`, `packages/remote/deploy/k8s/db/base/bootstrap-roles.sql`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/remote/deploy/k8s/db/README.md` (`BRMV-EX1`)
- **Exception process**:
  - Declare exception ID `BRMV-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `BRMV-EX1` `acknowledge` (approved by the conductor): the restore test of `db/README.md` compares the backup manifest with its own copy of the schema list. With the five Pages schemas in the manifest only, that test would fail on every backup taken after the copy. Three queries and two sentences change. Impact: documentation only. Rollback: revert the commit.
- `BRMV-EX2` `acknowledge`: this file replaces the content of #1314, so its commit may exceed 150 changed lines. Impact: none on product code. Rollback: revert the commit.
- `BRMV-F1` `attention`: the design compares after the restore has committed. The script compares inside the restore transaction first, so a lost node can never leave an unequal copy, then again from a new connection, as designed.
- `BRMV-F2` `attention`: a sequence ignores snapshots. While the source is in use, the check accepts a value between two readings of the source; once it is frozen both are equal and the check is exact.
- `BRMV-F3` `attention`: `pages_copy_reader` keeps the TEMP right that PostgreSQL gives to every login. Taking it away would change the live old database.
- `BRMV-F4` `attention`: a stopped node may leave a complete, equal copy without a finished Job. The next run refuses it; drop the five schemas with the target login if no Pages uses them.
- `BRMV-F5` `attention`: the namespace quota counts finished pods (`count/pods` 6, reached in the worst case). The Job is kept 30 minutes at most: delete it once its log is saved, and check the free count before a run. The dump is deleted by the script itself, on every exit but a brutal stop.
- `BRMV-F6` `acknowledge` (reviews I1 and N1): refused before the dump, by name: an object that the comparison does not describe, and an object of the five schemas that needs or names a user object of another schema. Publications over Pages tables are named, not copied. Object comments are copied, not compared. A function body is searched as text for `schema.name` of another schema, whatever its case, quotes and spaces; any other way to reach it is not seen, and the report says so. The check runs just before the snapshot of the dump.
- `BRMV-F7` `acknowledge` (reviews I3 and N2): each overlay pins the login of both URLs. The copy is refused if another login owns one of its schemas, relations, functions or types, or holds a right on them, or gets one by default. `pages_runtime` may use, not create.
- `BRMV-F8` `attention` (reviews M2 and N3): different database locales (provider, locale, collation version) are reported, not refused. The default collation of a database is always deterministic, so uniqueness cannot change; order and `lower()` can.
- `BRMV-F9` `attention` (review M3): a table that the reader login reads through PUBLIC is named in a warning, not refused, because the database is live.
- `BRMV-F10` `acknowledge` (review M5): DNS egress is limited to port 53 of the pods `k8s-app=kube-dns` of `kube-system`, the label that k8s measured on the cluster.

## AI Flaky tests
- Not applicable: no AI suite is in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one script, its manifests and its tests.

## UAT Management (in orchestration context)
- No interface changes. The rehearsal in preprod by stp-apps is the acceptance (design, 3.12 and 5.6).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the design sections and the Pages installer; verify the branch and the free ports; start from `main` at `24a4c1ac2`.
- [x] **Lot 1 — Script and logins**
  - [x] RED: `packages/remote/tests/pages-data-copy-pg.test.ts` (new) without the script, 21 failures.
  - [x] GREEN: `deploy/k8s/copy/base/copy.sh`, `deploy/k8s/copy/pages-roles.sql`, `deploy/k8s/copy/source-reader.sql`.
  - [x] Gate: `make -f packages/remote/Makefile test-remote-copy API_PORT=8772 UI_PORT=5172 MAILDEV_UI_PORT=1072 ENV=test-pages-data-copy`
- [x] **Lot 2 — Manifests**
  - [x] `packages/remote/tests/copy-manifests.test.ts` (new, written after the manifests); `deploy/k8s/copy/base/`, five overlays under `deploy/k8s/copy/overlays/`.
  - [x] `pgbackup-cronjob.yaml` and the restore test of `db/README.md` list the five Pages schemas.
  - [x] Gate: `make -f packages/remote/Makefile test-remote-manifests API_PORT=8772 UI_PORT=5172 MAILDEV_UI_PORT=1072 ENV=test-pages-data-copy`
- [x] **Lot 3 — Coexistence with Remote**
  - [x] `packages/remote/tests/migration-job-pg.test.ts` (updated): the migration passes unchanged next to the Pages schemas and logins, each side refused on the other's schemas.
  - [x] `test-remote-copy` becomes a prerequisite of `test-remote-db`; raise `REMOTE_DB_EXPECTED_PASS`; list the new files in `equivalence.json`.
  - [x] Gate: `make -f packages/remote/Makefile test-remote-db API_PORT=8772 UI_PORT=5172 MAILDEV_UI_PORT=1072 ENV=test-pages-data-copy`
- [ ] **Lot 4 — Final validation**
  - [x] API, UI and E2E tests: none in scope, no file changes there.
  - [x] The renders of Remote's current overlays are byte-identical to the baseline.
  - [ ] Draft pull request with this file as its source; branch CI green.
