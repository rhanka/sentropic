# Feature: M-SEN-3 — shared-namespace `remote` NetworkPolicies (PostgreSQL 5432 & Traefik 8080)

## Objective
Let the Remote v1 workload in the shared `sentropic-preprod` / `sentropic` namespaces reach the
shared PostgreSQL 17 on TCP 5432 (audit sink + `/readyz`) and let the cluster Traefik controller
reach `remote:8080`, without widening any existing Pages, API or UI peer.

## Scope / Guardrails
- Scope limited to the two new `deploy/k8s/base/17-networkpolicy-remote-to-postgres.yaml` policies,
  their `kustomization.yaml` entry, and one static contract test.
- No migration, no API/UI source change, no dependency change.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree `tmp/m-sen3` (branch `feat/k8s-remote-netpol`).
- Automated test campaigns run on `ENV=test-monday-netpol` / `ENV=test-m-sen3-fix` (review-fix pass), never on `ENV=dev`.
- In every `make` command, `ENV=<env>` is passed as the last argument.
- All new text in English.
- Spec authority: `spec/SPEC_EVOL_REMOTE_FASTLANE.md` r17 §5.5 (flow matrix), §8.6 `RX-W11`;
  pattern aligned line-for-line with `deploy/k8s/base/16-networkpolicy-pages-to-postgres.yaml` (PR #1143).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `deploy/k8s/base/17-networkpolicy-remote-to-postgres.yaml`
  - `deploy/k8s/base/kustomization.yaml`
  - `api/tests/unit/k8s-remote-networkpolicy.test.ts`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/**`
  - `api/src/**`
  - `ui/**`
  - `deploy/k8s/base/15-networkpolicy.yaml`
  - `deploy/k8s/base/16-networkpolicy-pages-to-postgres.yaml`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- No exception requested: the whole lot fits the Allowed Paths above.

## AI Flaky tests
- Not applicable: the only test added is a static, offline contract test over committed YAML.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- Rationale: single small manifest lot, no independent CI or long-running validation needed.

## UAT Management (in orchestration context)
- Mono-branch: no UI change, so no UAT checkpoint inside lots. Cluster-level confirmation of
  Remote pod readiness is deferred to M-STP-3 (`/readyz` + `AuditPgSink`).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify worktree/branch: `tmp/m-sen3` on `feat/k8s-remote-netpol` (clean at `0f872278d1`).
  - [x] Read `rules/MASTER.md`, `16-networkpolicy-pages-to-postgres.yaml`, `15-networkpolicy.yaml`,
        `deploy/k8s/base/kustomization.yaml`.
  - [x] Confirm environment mapping: `ENV=test-monday-netpol`, `API_PORT=9110`, `UI_PORT=5310`,
        `MAILDEV_UI_PORT=1210`.
  - [x] Confirm scope boundaries (`Allowed/Forbidden/Conditional`), no exception needed.

- [x] **Lot 1 — Remote NetworkPolicies**
  - [x] Add RED contract test `api/tests/unit/k8s-remote-networkpolicy.test.ts`.
  - [x] Add `deploy/k8s/base/17-networkpolicy-remote-to-postgres.yaml`
        (`allow-remote-to-postgres` 5432, `allow-traefik-to-remote` 8080).
  - [x] Register the file in `deploy/k8s/base/kustomization.yaml` beneath entry `16`.
  - [x] REVIEW-1147 fixes: `namespaceSelector.matchExpressions` negative assertion, plus rendered
        `preprod-a4`/`prod-a4` overlay evaluation of the remote flow matrix (positive and negative peers).
  - [x] Lot gate:
    - [x] `make test-api-unit SCOPE=tests/unit/k8s-remote-networkpolicy.test.ts API_PORT=9110 UI_PORT=5310 MAILDEV_UI_PORT=1210 ENV=test-m-sen3-fix`
    - [x] `make test-idp-sync-selftest ENV=test-monday-netpol` (kustomize build, prod + preprod parents)
    - [x] `make scope-check ENV=test-m-sen3-fix`
    - [x] Zero diff on `15-networkpolicy.yaml`, `16-networkpolicy-pages-to-postgres.yaml`, port 80.

- [x] **Lot 2 — Close**
  - [x] `make down ENV=test-m-sen3-fix`
  - [x] Push branch and open PR #1147 (no merge).
