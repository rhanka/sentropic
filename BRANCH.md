# Feature: Make KUBECONFIG mandatory for every kubectl-bearing make target

## Objective
Remove the `KUBECONFIG ?= $(HOME)/.kube/poc.yaml` default, which still points at the retired
Scaleway Kapsule cluster, and make every target that runs `kubectl` fail with one clear message
when `KUBECONFIG` is empty, so a bare `make k8s-deploy` can never apply prod manifests to the
wrong cluster.

## Scope / Guardrails
- Scope limited to the `Makefile` kubeconfig guard, the doc call sites that invoke those targets, and `BRANCH.md`.
- No migration in `api/drizzle/*.sql`.
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/top-ai-ideas-fullstack` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development must happen in isolated worktree `tmp/kubeconfig-mandatory` (even for one active branch).
- Automated test campaigns must run on dedicated environments (`ENV=test` / `ENV=e2e`), never on root `dev`.
- UAT qualification branch/worktree must be commit-identical to the branch under qualification (same HEAD SHA; no extra commits before sign-off).
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.
- Never run a non-dry-run k8s target on this branch; never `kubectl` against a cluster.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `deploy/k8s/README.md`
  - `docs/runbooks/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile` (allowed only under exception `BR-KCFG-EX1` below)
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql` (max 1 file)
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- **BR-KCFG-EX1** (status: `used`): `Makefile` is a default-forbidden path; this branch modifies it
  to delete the `KUBECONFIG ?= $(HOME)/.kube/poc.yaml` default and to add a single `require-kubeconfig`
  guard that every `kubectl`-bearing target depends on.
  - Reason: the retired-default can deploy prod manifests to the retired Scaleway cluster, which
    still holds a stale `sentropic` namespace; a silent default is the defect itself.
  - Impact: every operator and every CI job must pass `KUBECONFIG=` explicitly. Callers that relied on
    the implicit default now fail fast with a clear message instead of writing to the wrong cluster.
  - Rollback: revert the commit.

## AI Flaky tests
- No test-suite change on this branch; the proof is the `require-kubeconfig` guard execution plus
  the two `make -n` dry runs recorded in `proof.log`.
- Acceptance rule (if a suite is touched): accept only non-systematic provider/network/model
  nondeterminism as `flaky accepted`; never amend tests with additive timeouts; capture explicit
  user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one atomic defect (a dangerous Makefile default) with a mechanical proof; no parallel CI need.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only.
- This branch has no UI surface; operator acceptance is the two `make -n` dry runs in `proof.log`.
- Execution flow: develop in `tmp/kubeconfig-mandatory`, push branch, then UAT from the root workspace if requested.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`.
  - [x] Confirm isolated worktree `tmp/kubeconfig-mandatory` and branch `fix/makefile-kubeconfig-mandatory`.
  - [x] Capture the kubectl-bearing target inventory (17 targets) and the existing guard patterns.
  - [x] Confirm command style: `make ... <vars> ENV=<env>` with `ENV` last.
  - [x] Declare `BR-KCFG-EX1` for the `Makefile`.

- [x] **Lot 1 — Makefile kubeconfig guard**
  - [x] Delete `KUBECONFIG ?= $(HOME)/.kube/poc.yaml` and fix the stale header comment.
  - [x] Add one reusable guard target that fails when `KUBECONFIG` is empty, naming the variable.
  - [x] Wire the guard into every target that runs `kubectl`; leave non-kubectl targets untouched.
  - [x] Cover the non-`k8s-` kubectl callers: `db-backup-prod` (its inline duplicate guard replaced by
    the shared one) and the three Job launchers (`oauth-register-client-job`,
    `oauth-register-service-client-job`, `cm-account-approve-job`), which previously ran against an
    empty implicit `KUBECONFIG` with no check.
  - [x] Keep `k8s-pgbackup-restore` OUT of the guard: it reads `RESTORE_KUBECONFIG` only, deliberately
    refusing the production admin identity, so a `KUBECONFIG` requirement would both break every
    documented restore call and defeat that credential separation.
  - [x] Lot gate:
    - [x] `make -n k8s-deploy ENV=test-kcfg` prints the guard, and the guard executes non-zero.
    - [x] `make -n k8s-deploy KUBECONFIG=/nonexistent ENV=test-kcfg` gets past the guard.

- [x] **Lot 2 — Doc call sites**
  - [x] Grep `docs/`, `README*`, `deploy/**/README*`, `.github/workflows` for `make k8s-` / `db-backup-prod` calls.
  - [x] Fix the one bare call (`make k8s-bundle-secret` in `deploy/k8s/README.md`); the multiline
    `k8s-pgbackup-restore` examples correctly pass `RESTORE_KUBECONFIG`.
  - [x] Verify each CI call already passes `KUBECONFIG` explicitly (`ci.yml:2800`, `ci.yml:3902`); no workflow change needed.
  - [x] Document that `KUBECONFIG` is now mandatory.

- [x] **Lot N-1 — Docs consolidation**
  - [x] No `spec/BRANCH_SPEC_EVOL.md` created; nothing to integrate or delete.

- [x] **Lot N — Final validation**
  - [x] Proof captured in `proof.log` (guard execution + both dry runs; `-n` alone cannot show a non-zero status).
  - [x] Final gate step 1: PR opened with this `BRANCH.md` as body (no merge).
