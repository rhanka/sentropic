# Feature: `auth-idp` `remote` OAuth Client Preset & preprod host map (`M-SEN-2`)

## Objective
Ship the prod-safe `remote` OAuth client preset (`REMOTE_CLIENT_PRESET`, `OAUTH_CLIENT_TENANT_ID`
binding and fail-closed tier policy) in `api/src/scripts/oauth-register-client.ts`, plus the
`remote.sent-tech.ca,preprod.remote.sent-tech.ca` entry in the preprod IdP identity-sync host map,
per `spec/SPEC_EVOL_REMOTE_FASTLANE.md` r17 §5.5 / §6.1 clause 1.

## Scope / Guardrails
- Scope limited to `api/src/scripts/oauth-register-client.ts`, `api/tests/unit/oauth-register-remote-client.test.ts`, `deploy/k8s/overlays/preprod/idp-identity-sync/host-map.csv`, plus this `BRANCH.md`.
- No npm library publish; ships in the `sentropic-api:main` image used by `36-oauth-register-client-job.yaml`.
- No migration, no UI change in this branch.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree `tmp/m-sen2`.
- Tests run on a dedicated environment (`ENV=test-monday-idp`), never on `ENV=dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `api/src/scripts/oauth-register-client.ts`
  - `api/tests/unit/oauth-register-remote-client.test.ts`
  - `deploy/k8s/overlays/preprod/idp-identity-sync/host-map.csv`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/**`
  - `ui/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRMS2-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- Resumed after a machine shutdown; the two planned commits (`5a6cca4256` red tests, `e2086f1902`
  feature, `2537caaff0` style fix) were already on the branch and were not redone. One follow-up
  fix commit (`5771457238`) made the previously-unrun unit tests green: unknown tenants are now
  refused in `parseTenantId`, and the `remote` preset allows an explicitly empty
  `OAUTH_CLIENT_TENANT_ID` so a secret-only rotation preserves the stored `tenant_id` (§3 rule 5);
  the reserved-name throw loop in the test no longer lists the empty string, which is the rotation
  case, not a refusal (§4 lists only `remote` / `remote-prod`).

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single lot M-SEN-2, Wave 1, parallel with M-SEN-1 / M-SEN-3)
- Rationale: one self-contained lot; no sub-workstreams needing independent CI.

## Gates
- [x] `make up-api-test API_PORT=9105 UI_PORT=5305 MAILDEV_UI_PORT=1205 ENV=test-monday-idp`
- [x] `make test-api-unit SCOPE=tests/unit/oauth-register-remote-client.test.ts ... ENV=test-monday-idp` (11/11 pass)
- [x] `make typecheck-api ... ENV=test-monday-idp`
- [x] `make test-idp-sync-selftest ENV=test-monday-idp` (74 PASS, 0 failures)
- [x] `make scope-check ENV=test-monday-idp`
- [x] `make down ENV=test-monday-idp` (zero running containers)
