# Feature: Restore Cluster Mesh 0.41.0 published and candidate install qualification

## Objective
Restore `qualify-published-install` for `@sentropic/cluster-mesh@0.41.0` (both post-publication and PR candidate lanes) by recording `@sentropic/contracts@0.3.3` in the mounted frozen-registry consumer catalog (`scripts/ci/consumer-locks.json`), and print the tail of `qualify.log` on failure so future failures are immediately diagnosable in CI logs.

## Scope / Guardrails
- Scope limited to `scripts/ci/consumer-locks.json`, `scripts/ci/qualify-published-install.mjs`, and their unit tests (`scripts/ci/ci-lockfile-installs.test.mjs`, `scripts/ci/qualify-published-install.test.mjs`).
- Make-only workflow, no direct Docker commands where make targets exist.
- Work in clone `/home/antoinefa/src/sentropic/tmp/clones/cm-install-041` on branch `fix/cluster-mesh-041-install`.
- Automated tests run on dedicated `ENV=test-cm-install-041`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.
- Zero Python.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/consumer-locks.json`
  - `scripts/ci/qualify-published-install.mjs`
  - `scripts/ci/qualify-published-install.test.mjs`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - None required.

## Feedback Loop
- `clarification`: Root cause confirmed locally via `make qualify-published-install PKG=@sentropic/cluster-mesh@0.41.0 ... ENV=test-cm-install-041` — `qualify.log` shows `npm error code ETARGET` / `No matching version found for @sentropic/contracts@^0.3.3.` because `LOCKED_INSTALL_MOUNTS` mounts only `scripts/ci` and root `package-lock.json` (where `@sentropic/contracts` is a workspace link skipped by `addLock`), while `scripts/ci/consumer-locks.json` still only carries `@sentropic/contracts@0.3.2` (added in `2486ed5c8`).

## AI Flaky tests
- None expected.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single focused fix branch)
- [ ] **Multi-branch**
- Rationale: Single cohesive CI/qualification fix touching 4 files under `scripts/ci/`.

## UAT Management (in orchestration context)
- No UI changes; UAT not applicable.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `fix/cluster-mesh-041-install` from `origin/main` `6c964c91f`.
  - [x] Read `rules/MASTER.md` and `plan/BRANCH_TEMPLATE.md`.
  - [x] Reproduce `make qualify-published-install` failure and read `qualify.log`.
  - [x] Identify root cause (`@sentropic/contracts@0.3.3` missing from `scripts/ci/consumer-locks.json`, plus silent `qualify.log` on failure).
  - [x] Confirm scope boundaries and write `BRANCH.md`.

- [x] **Lot 1 — Regression tests (RED first)**
  - [x] Add test in `scripts/ci/ci-lockfile-installs.test.mjs` asserting the mounted frozen-registry universe (without `selected/package-lock.json`) serves `@sentropic/cluster-mesh` runtime `@sentropic/*` deps including `@sentropic/contracts@0.3.3`.
  - [x] Add test in `scripts/ci/qualify-published-install.test.mjs` asserting `qualify.log` tail is printed to stdout on failure and omitted on pass.
  - [x] Run `make test-publishable-manifests SCOPE=scripts/ci/ci-lockfile-installs.test.mjs ENV=test-cm-install-041` and `make test-qualify-published-install ENV=test-cm-install-041` and confirm RED.

- [x] **Lot 2 — Fix**
  - [x] Add `@sentropic/contracts@0.3.3` (registry URL + verified sha512 integrity, keeping `0.3.2`) to `scripts/ci/consumer-locks.json`.
  - [x] Print tail of `qualify.log` (last 40 lines) to stdout in `finish()` of `scripts/ci/qualify-published-install.mjs` when `status === 'fail'`.

- [ ] **Lot 3 — Verification & PR**
  - [x] Re-run `make qualify-published-install PKG=@sentropic/cluster-mesh@0.41.0 ... ENV=test-cm-install-041` and confirm PASS (all runtime entry points including `./compose/pages`).
  - [x] Run `make test-publishable-manifests SCOPE=scripts/ci/ci-lockfile-installs.test.mjs ENV=test-cm-install-041` (32/32 pass), `make test-publishable-manifests ENV=test-cm-install-041` (162/162 pass), and `make test-publishable-manifests SCOPE="--test-force-exit scripts/ci/qualify-published-install.test.mjs" ENV=test-cm-install-041` (all 21 test assertions pass; 6 `kill EACCES` teardown errors from container seccomp).
  - [x] Run `make typecheck-cluster-mesh ENV=test-cm-install-041` (pass), `make lint-cluster-mesh ENV=test-cm-install-041` (0 errors, 4 pre-existing warnings), `make test-cluster-mesh ENV=test-cm-install-041` (353/353 files passed, 3512 passed, 0 failed, 0 type errors).
  - [x] Run `make scope-check` (`PASS C2 (sentropic)`).
  - [x] Verify `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` is untouched and `@sentropic/contracts` keeps its registry URL.
  - [ ] Cleanup `make down ENV=test-cm-install-041; make clean-node-modules ENV=test-cm-install-041`.
  - [ ] Push branch and open PR (do not merge).
