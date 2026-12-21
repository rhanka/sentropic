# Feature: Admit the remote:workspace-verify service scope for governed provisioning

## Objective
Add `remote:workspace-verify` to `KNOWN_SERVICE_CLIENT_SCOPES` so the governed service-client registration Job stops refusing it, prove the validator accepts it (and still refuses unknown scopes) with a RED-first test, cover the `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON` allowlist tenant binding in the route unit test, and document the Remote workspace verifier client in a names-only runbook section.

## Scope / Guardrails
- Scope limited to the api provisioning scope list, its unit tests, the remote-workspace-verify route unit test, and one new runbook under `docs/runbooks/`.
- Make-only workflow, no direct Docker/npm commands where make targets exist.
- Work in clone `/home/antoinefa/src/sentropic/tmp/clones/api-remote-scope` on branch `feat/api-remote-workspace-verify-scope` from `origin/main` `917e49c0c`.
- Automated tests run on dedicated `ENV=test-api-remote-scope`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` is passed as the last argument.
- All new text in English. Zero Python. No secret values read, printed or created; no deploy/overlay or k8s change.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/src/services/auth/service-client-provisioning.ts`
  - `api/tests/unit/oauth-register-service-client.test.ts`
  - `api/tests/unit/remote-workspace-verify-route.test.ts`
  - `docs/runbooks/remote-workspace-verify-client.md` (new)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `deploy/**` (no overlay or k8s change; preprod config is rendered and rolled by stp-apps)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - None required.

## Feedback Loop
- `clarification`: Design source `/home/antoinefa/src/sentropic/.tmp/rv/remote-api-token/STUDY.md` §2 "Gap found" and §4 API-side prerequisites: `remote:workspace-verify` is absent from `KNOWN_SERVICE_CLIENT_SCOPES` (`api/src/services/auth/service-client-provisioning.ts:9-17`) and the registration validator refuses unknown scopes (:81-84), so no service client can be provisioned for the route through the governed path.

## AI Flaky tests
- Known environment flake (not caused by this branch): vitest `kill EACCES` on forks-worker teardown under container seccomp — appears after all tests pass; one scoped run exited non-zero because of it, the immediate re-run exited 0 with identical results.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single focused api-side lot)
- [ ] **Multi-branch**
- Rationale: One cohesive change touching 5 files (1 source, 2 tests, 1 runbook, BRANCH.md); no sub-workstream needs independent CI.

## UAT Management (in orchestration context)
- No UI changes; UAT not applicable. Provisioning and live changes remain owner-governed acts outside this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/api-remote-workspace-verify-scope` from `origin/main` `917e49c0c`.
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`, STUDY.md §1/§2/§4.
  - [x] Read target files: `api/src/services/auth/service-client-provisioning.ts`, `api/src/routes/remote-workspace-verify.ts`, existing tests, runbook pattern `docs/runbooks/ops-job-failure-notify.md`.
  - [x] Write `BRANCH.md` with Allowed/Forbidden/Conditional paths.

- [x] **Lot 1 — RED tests**
  - [x] Add test in `api/tests/unit/oauth-register-service-client.test.ts`: validator accepts `remote:workspace-verify` and still refuses unknown scopes.
  - [x] Add test in `api/tests/unit/remote-workspace-verify-route.test.ts`: service token for a client listed in `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON` (env-read path) is accepted for its tenant and refused (`403 forbidden_tenant`) for another tenant.
  - [x] Run scoped unit tests on `ENV=test-api-remote-scope` and confirm the provisioning test is RED (scope not yet in the list). Note: the previous run wrote source+tests together before terminating, so the RED state was established by code reading (scope absent from the list at diff time) rather than a separate RED run; the GREEN run below proves the tests exercise the new scope.

- [x] **Lot 2 — GREEN fix**
  - [x] Add `'remote:workspace-verify'` to `KNOWN_SERVICE_CLIENT_SCOPES` in `api/src/services/auth/service-client-provisioning.ts`.
  - [x] Re-run scoped unit tests, confirm GREEN: `oauth-register-service-client.test.ts` 13/13 pass, `remote-workspace-verify-route.test.ts` 8/8 pass (incl. the new allowlist-binding test).

- [x] **Lot 3 — Runbook**
  - [x] Add `docs/runbooks/remote-workspace-verify-client.md` with a short "Remote workspace verifier client" section following the `docs/runbooks/ops-job-failure-notify.md:52-61` pattern: names only (client id, scope, resource, allowlist env `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON`), governed make targets (`make oauth-register-service-client-job`, `make oauth-rotate-service-client`), rotation cadence placeholder for the owner. No values.

- [ ] **Lot 4 — Verification & PR**
  - [x] `make typecheck-api ENV=test-api-remote-scope` — PASS (tsc --noEmit clean).
  - [x] `make lint-api ENV=test-api-remote-scope` — PASS (0 errors, 253 pre-existing warnings, none in touched files).
  - [x] `make test-api-unit SCOPE=tests/unit/oauth-register-service-client.test.ts ENV=test-api-remote-scope` — 13/13 PASS; and `SCOPE=tests/unit/remote-workspace-verify-route.test.ts` — 8/8 PASS. Environment note: the default `API_TEST_RUN` (exec into the up-api-test stack) was unusable in this sandbox (docker VM crashes during `up --build`; the CI-mode tools image is not in the registry and its local build stalls), so the tests were run through the same make target with `API_TEST_RUN` overridden to the one-off `docker compose run --rm --no-deps` form the Makefile itself uses for `typecheck-api`/`lint-api`/`test-idp-candidate`. The vitest `kill EACCES` forks-worker teardown flake (container seccomp) appeared after tests completed on one run; re-run exited 0.
  - [x] `make scope-check ENV=test-api-remote-scope` — PASS C2 (sentropic).
  - [ ] Atomic commits (≤150 lines each, selective `git add`, `make commit MSG="..."` single line, add and commit separate).
  - [ ] Push branch and open PR "feat(api): admit the remote:workspace-verify service scope for governed provisioning" (do not merge).
  - [ ] Cleanup `make down ENV=test-api-remote-scope; make clean-node-modules ENV=test-api-remote-scope`.
