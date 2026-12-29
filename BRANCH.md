# Feature: Administration screens tell the truth

## Objective
- [x] Fix four confirmed defects of the administration screens: "Delete all data", queue purge, account approval, buttons that the server refuses.

## Scope / Guardrails
- [x] Scope limited to the application (`api/`, `ui/`); no change in `packages/**`, no migration.
- [x] Make-only workflow; `ENV=test-admin-fixes` passed as the last argument.
- [x] Isolated worktree `tmp/admin-fixes`; root workspace left untouched.
- [x] All new text in English; screen texts in French and English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths**: `BRANCH.md`, `api/src/app.ts`, `api/src/routes/namespaces/**`, `api/src/services/identity/**`, `api/tests/**`, `ui/src/**`, `ui/tests/**`
- [x] **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `packages/**`
- [x] **Conditional Paths**: `api/drizzle/*.sql`, `.github/workflows/**` (none needed)

## Feedback Loop
- [ ] `attention`: no screen lowers an administrator until a role change function exists.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: four small independent changes, one final test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Fixes**
  - [x] Remove "Delete all data": card, texts, route and authority.
  - [x] Queue purge limited to the selected workspace, with real counts.
  - [x] Approval only for accounts that wait for it.
  - [x] Buttons shown only to the roles that the server accepts.
- [ ] **Lot 2 — Final validation**
  - [ ] `make typecheck-api typecheck-ui lint-api lint-ui ENV=test-admin-fixes`
  - [ ] `make test-api-queue SCOPE=tests/queue/queue-purge-workspace.test.ts ENV=test-admin-fixes`
  - [ ] `make test-api-endpoints SCOPE=tests/api/admin-users.test.ts ENV=test-admin-fixes`
  - [ ] `make test-api-endpoints SCOPE=tests/api/cluster-mesh-admin-cutover.test.ts ENV=test-admin-fixes`
  - [ ] `make test-api-endpoints SCOPE=tests/api/root-mount-fence-completeness.test.ts ENV=test-admin-fixes`
  - [ ] `make test-ui SCOPE=tests/settings/admin-screens.test.ts ENV=test-admin-fixes`
  - [ ] `make test-ui SCOPE=tests/stores/me.test.ts ENV=test-admin-fixes`
  - [ ] UAT: settings and home page as `admin_app`, `admin_org` and `guest`.
  - [ ] PR from this file, CI green, then remove `BRANCH.md` and merge.
