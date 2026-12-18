# Revoke the tier Remote OAuth client and prepare rollback for production

## Objective
- [x] Scope M9 to the exact Remote client and its grants. Keep Pages and shared keys intact.

## Scope / Guardrails
- [x] Use tmp/clones/remote-rollback, test-remote-rollback, ports 9592 / 5892 / 1592.
- [x] No cluster changes or merge. Use the existing registration Job for controlled reapplication.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `deploy/ci/pages-prod/operator.mjs`
  - `scripts/ci/pages-prod.test.mjs`
  - `packages/remote/deploy/**`
  - `packages/remote/equivalence.json`
  - `packages/remote/tests/**`
  - `api/src/scripts/**`
  - `api/tests/api/auth/**`
  - `api/package.json`
  - `deploy/k8s/base/*oauth-remote*.yaml`
  - `deploy/k8s/overlays/preprod/idp-identity-sync/**`
  - `deploy/ci/idp-identity-sync/**`
  - `scripts/ci/oauth-remote*.mjs`
  - `scripts/ci/consumer-locks.json`
  - `Makefile`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`

## Pages rollout exception for PR 1263
- [x] BR1263-EX1 — Allow Makefile to expose a sequenced rollout, offline recovery and local tests. Existing deploy cannot hold IdP through API migrations. Impact is limited to explicit new targets and their validation. Revert the targets and helpers to withdraw the procedure and keep production on hold.

## fix(prod): adapt Pages operator to live export lock and absent artifact-content
- [x] Keep the exporter precheck and leave image updates to the platform admin.
- [x] Allow an absent artifact-content deployment during rollback and resume. Still block on replicas, lingering pods or other kubectl errors.
- [x] Run `make test-pages-prod API_PORT=9995 UI_PORT=6195 MAILDEV_UI_PORT=1995 ENV=test-prod-fix` without cluster access.
- [x] BR1266-EX1 — Run test-pages-prod at nice 19 in local and CI runs. The Makefile change selects full integration for the mixed operator and test change required by consumer-contracts. Remove the nice prefix to revert.

## Feedback Loop
- [x] Assert the bound CM ledger rows and exercise a userinfo-compatible token before and after rollback.
- [x] Hydrogen 2 — expose DRY_RUN in the governed Job, test its rendered arguments and start unit 2 with a preview.
- [x] Hydrogen 2 — rehearse disable and revoke through the exclusive writer with a rollback sentinel.
- [x] Hydrogen 1 — re-enable via the audited Remote registration upsert and check repeat registration.
- [x] Hydrogen 1 — audit Remote disable, grant removal and each CM revocation in the writer transaction.
- [x] Use the CM OAuth reader for account consents. Assert revocation independently after deletion and after replica import.
- [x] BR09-EX3 adds only the published contracts 0.3.2 consumer profile for mesh 0.31.2. Remove that entry to revert the frozen registry update.
- [x] BR09-EX2 records the rollback guide and refreshes only the changed DSN fixture digest. Revert with the fixture and guide.
- [x] BR09-EX1 permits Makefile for a governed Remote Job and test wiring. Remove the additive target and test entry to revert.

## AI Flaky tests
- [x] No exceptions requested.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for the rollback rehearsal.

## UAT Management
- [ ] Operator rehearses units 1–7 in preprod. No UI, plugin or IDE changes.

## Plan / Todo (lot-based)
- [x] Inspect the activation receipt, IdP and pinned site-login implementation.
- [x] Pin Traefik hairpin egress in manifests.test.ts.
- [x] Separate optional audit keys in overlay-contract.test.ts and check credential-projection.test.ts.
- [x] Mutate the isolated DSN projection in negative fixtures.
- [x] Normalize effective ACLs in the restore procedure.
- [x] Record cookie evidence and run session-rollback.test.ts.
- [x] Implement transactional client removal and verification.
- [x] Protect tier-local Remote policy and grants during sync and run clients-test.sh.
- [x] Exercise the governed Job wrapper locally.
- [x] Prove HTTP refusals, reapplication and policy isolation in oauth-remote-rollback.test.ts.
- [x] Document rehearsal commands in packages/remote/deploy/OAUTH-ROLLBACK.md, separate from workload namespace withdrawal.
- [x] Local checks passed for 44 API tests, API typecheck and lint (warnings), the compiled verification entrypoint, 107 sync checks, SQL sync, 14 Job tests, 70 rendered manifest tests and the session rollback tests.
- [ ] Verify required checks and review threads. Leave merge to the conductor.
