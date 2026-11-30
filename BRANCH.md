# Feature: preprod IdP sync carries public OIDC client pages with host rewrite

## Objective
Carry the new public PKCE OIDC client `pages` from prod to preprod with host rewriting via `host-map.csv`.

## Scope / Guardrails
- Scope limited to preprod IdP identity sync client convergence for `pages`.
- No migration in `api/drizzle/*.sql`.
- Make-only workflow, no direct Docker commands.
- No Python, no secret, no prod or cluster action.
- Work in `tmp/idp-sync-pages` on branch `fix/idp-sync-pages-host`.
- Tests on `ENV=test-idp-sync-pages`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `deploy/k8s/overlays/preprod/idp-identity-sync/host-map.csv`
  - `deploy/ci/idp-identity-sync/clients-test.sh`
  - `deploy/ci/idp-identity-sync/README.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- No exceptions declared.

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
- Rationale: single small client-convergence change, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI changes in this branch, no UAT checkpoints.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read MASTER.md, sync README, host-map, bundle checks, selftests, clients-test.
  - [x] Confirm worktree `tmp/idp-sync-pages` on branch `fix/idp-sync-pages-host`.
  - [x] Capture make targets: `test-idp-sync-selftest`, `test-idp-sync-sql`.
  - [x] Define environment `ENV=test-idp-sync-pages`.
  - [x] Confirm scope and guardrails.
- [x] **Lot 1 — pages host convergence**
  - [x] RED: pages convergence case fails without the host-map row.
  - [x] GREEN: host-map row added, bundle/selftest agreement holds, README host list updated.
  - [x] Lot gate: `test-idp-sync-selftest` and `test-idp-sync-sql` pass.
- [ ] **Lot 2 — Ship**
  - [ ] `scope-check` passes, selective add, `make commit`, push, open PR (no merge).
  - [ ] Delete `BRANCH.md` before merge.
  - [ ] Write `.tmp/rv/idp-sync-pages.md` and `.done`.
