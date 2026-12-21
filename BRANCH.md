# feat(remote): verify Remote enrollment status and renew workstation leases

## Objective
- [x] Extend #1281 with the existing Cluster Mesh signed status and refresh protocol.
- [x] Produce exact client profile bytes for h2a #1182 using the same destination as #1281.
- [x] Match h2a #1159 and #1160 using the shared signed ceremony and the dedicated Remote origin.

## Scope / Guardrails
- [x] Preserve protocol literals, owner controls, CSP and the existing workstation. Keep other services and empty-state commands unchanged.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
  - `api/src/services/cluster-mesh/workspace-authority.ts`
  - `api/src/routes/remote-workspace-verify.ts`
  - `api/src/app.ts`
  - `api/tests/unit/remote-workspace-authority.test.ts`
  - `api/tests/unit/remote-workspace-verify-route.test.ts`
  - `packages/auth-hono/src/site-login/**`
  - `packages/auth-hono/tests/site-login-step-up.spec.ts`
  - `packages/auth-hono/package.json`
  - `package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `scripts/ci/consumer-boundaries.json`
  - `scripts/ci/compatibility-classifier.mjs`
  - `scripts/ci/compatibility-classifier.test.mjs`
  - `scripts/ci/consumer-contracts.mjs`
  - `scripts/ci/consumer-contracts.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/**`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.
  - [x] BR1281-EX1 (conductor, 2026-12-19) — selected fixture pins auth-hono 0.19.2 while this PR packs 0.19.3. Update only the packaging fixture manifest and lock to verify the sibling archive. Roll back both pins together with the auth-hono bump.
  - [x] BR1285-EX1 (conductor, 2026-12-20) — `scripts/ci/{consumer-boundaries.json,compatibility-classifier.mjs,compatibility-classifier.test.mjs,consumer-contracts.mjs,consumer-contracts.test.mjs}`. Rationale: run 50628896195 failed `consumer-contracts` because `classifyFileArea` rejected `packages/remote/{Makefile,deploy/sql/enrollment.sql,equivalence.json,scripts/export-client-profile.mjs}`, fell back to full selection with duplicate lanes, and private zero-edge packages with an owning validation (`remote` -> `validate-remote`) had no non-full path; making `packages/remote/**` global would violate owner orthogonality (19/12 Q2). Impact: known-package support files are classified as `package-support`, private zero-edge owned packages marked `private: true` in `consumer-boundaries.json` require only their owning validation, `fullSelection` is deduplicated, and unknown packages/areas/mixed slugs stay fail-closed (full). Rollback: revert the two `scripts/ci/` commits; no other file depends on them.
  - [x] BR1294-EX1 (owner, 2026-12-20) — `.github/workflows/ci.yml` (`validate-remote` line 1959 `INTEROP_STRICT=0`; `publish-remote-image` line 3126 `INTEROP_STRICT=0`). Rationale: owner chose non-strict interop on both PR/main and publication (owner ruling 2, 2026-12-20) while published `@sentropic/h2a` `0.98.13-rc.6` omits `workspaceId` and production remains fail-closed, so `main` can publish the image instead of blocking on the 6 known pending cases; both steps use the same exact-text judge over `packages/remote/tests/interop-gate/expected-failures.json`, so any other failure or changed message still blocks CI and publication. Single removal condition: H2A PR-H1 published and interop pin bumped, then restore strict (`INTEROP_STRICT=1` / remove override) in both `validate-remote` and `publish-remote-image`. Rollback: revert the `INTEROP_STRICT=0` overrides and comments in both jobs of `.github/workflows/ci.yml`.
  - [x] BR1294-EX2 (owner, 2026-12-20) — `.github/workflows/ci.yml` (`deploy-preprod` `if:` guard `&& vars.LEGACY_DEPLOY_PREPROD == 'enabled'` and `changes` `CI_SELECTION_CONTEXT` `vars.LEGACY_DEPLOY_PREPROD`), `scripts/ci/ci-expected-results.mjs`, `scripts/ci/consumer-contracts.mjs`, `scripts/ci/consumer-contracts.test.mjs`, `scripts/ci/publishable-ci-wiring.test.mjs`, `scripts/ci/tested-tree.test.mjs`. Rationale: owner order via stp-apps (2026-12-20) forbids any `main` push from redeploying a new legacy app version to preprod until `sentropic-apps` completes its zero-diff takeover of preprod/prod as-is; repository variable `LEGACY_DEPLOY_PREPROD` is absent by default so `deploy-preprod` is skipped and `ci-gate`/`ci-capacity-receipts`/`release-receipts` accept the skip, while publish jobs are untouched. Removal condition: `sentropic-apps` zero-diff takeover, then D1 deletes `deploy-preprod`. Rollback: set repository variable `LEGACY_DEPLOY_PREPROD` to `enabled` (or revert this commit).

## Feedback Loop
- [x] The conductor confirmed the nonce-free unknown poll result and authorized the missing denial purpose in auth-hono.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Mono-branch on test-remote-enroll with ports 9611, 5911 and 1611.

## UAT Management (in orchestration context)
- [ ] On preprod, compare the CLI fingerprint and code, confirm with a passkey and check remote up. Repeat with denial.

## Plan / Todo (lot-based)
- [x] Integrate #1286 and preserve the distribution instructions alongside renewal.
- [x] Reject a signed status replay across processes and restrict opening to the mapped account.
- [x] Exercise signed status, challenge, refresh and replay in migration-job-pg.test.ts via fixtures/enrollment-pg.ts.
- [x] Bind lease deadlines to live service approval in enrollment-store.ts and trunk-v1.ts.
- [x] Verify the refresh key projection in credential-projection.test.ts.
- [ ] Verify type checking, relocation and database gates with the deployment routes.
- [x] Integrate #1281 at 118fafff6 with the tested Cluster Mesh 0.31.5 packaging fixture.
- [x] Check the enterprise vector, pin and invalid metadata in activation.test.ts.
- [x] Export the profile without credentials or automatic endpoint discovery.
- [x] Match h2a #1182 at 099f1560b for identifiers, account bindings and preprod markers.
- [x] Document independent distribution and revision changes.
- [x] Fix the step-up allowlist and test site-login-step-up.spec.ts.
- [x] Consume the same-PR auth package in Remote.
- [x] Apply the enrollment schema through the Remote migration job.
- [x] Compare enrollment-schema.test.ts against the exported mesh migrations and preserve scoped test selection.
- [x] Bootstrap the owner and persist the provisioned key without overwriting revocation. Verify backup counts for mesh tables.
- [x] Resolve the signed trunk identity from PostgreSQL and enforce the granted usage.
- [x] Use enrollment spelling internally and retain the signed wire field names.
- [x] Revalidate at activation and on live links. Check service withdrawal and revoked keys in PostgreSQL.
- [x] Bind signed open and poll to the production origin. Trace fresh owner decisions.
- [x] Render the bilingual review in the authenticated shell.
- [x] Exercise signed enrollment and the trunk in migration-job-pg.test.ts with fixtures/enrollment-pg.ts.
- [x] Exercise enrollment-ui.test.ts, including bilingual controls, missing proof, expiry, escaping and CSP.
- [x] Document the migration, seed and public routes for stp-apps.
- [x] Record Remote files changed since relocation in equivalence.json.
- [x] Check the enrollment schema on startup, preserve emergency access, and prevent caching of codes.
- [x] Exercise the CLI, edge rules and passkey popup together in the Chromium gate.
- [x] Match mesh key revocations by fingerprint and verify the seed stays revoked after restart.
- [x] Probe service-list access and ceremony locking in the migration Job.
- [x] Preserve Origin on the same-site passkey form POST in Chromium.
- [x] Integrate main through 59c70f8fe and preserve the Remote plan.
- [x] Pin the selected fixture to auth-hono 0.19.3 and the packed sibling integrity from job 155627244344.
- [x] Check lazy packaging in CI on c3de4a8ca.
- [x] Integrate main through c2fb81fe0, retaining artifacts 0.2.34 and auth-hono 0.19.3 in the selected fixture.
- [x] Bind enrollment, owner proofs and the broker to the configured cluster and OIDC origin.
- [x] Validate configured production, enterprise and explicit qualification profiles in activation.test.ts.
- [x] Store explicit Remote acceptance in the approval transaction and restrict the provisioned key to qualification.
- [x] Exercise separate workstation decisions and explicit Remote acceptance in migration-job-pg.test.ts and enrollment-ui.test.ts.
- [x] Document profile selection, one signed request per workstation, passkey scope and service limits.
- [x] Validate the Remote candidate, lazy packaging and ci-gate on d44919bd4.
- [x] Integrate c48ac7127 with its Cluster Mesh 0.31.5 fixture and retain the Remote plan.
- [x] Integrate main through 871939035, retaining artifacts 0.2.35 and auth-hono 0.19.3 in the selected fixture.
- [x] Integrate main through 9c7a5c869, retaining auth-hono 0.19.3 and the CI-packed auth-ui 0.9.4 pin in the selected fixture.
- [x] Cross-review by Mistral 5 Flash of #1281 and its stack on 87a797284: no findings.
- [x] Use the canonical `h2a remote enroll` spelling in the Remote empty state, its copy action and its test (owner request, h2a rc.10 verb).
- [x] Show the V6 commands already decided by the owner, `h2a cluster enroll` then `/h2a:rc`, with FR/EN guidance and the matching test.
- [x] Replace semantic prompt-bar quick chips with raw keys sending single digits without Enter (verified against all five CLI menus).
- [x] Configure enabled enrollment usages from config and accept observe+operate in open route.
- [x] Display requested view and control permissions on the approval page and enforce uppercase code input.
- [x] Verify observe+operate enrollment and the trunk write check in unit and PostgreSQL tests.
- [x] Scope enrollment-ui assertions to booleans inside the card and restore English labels before clicking raw-key chips.
- [x] Serve exported client profiles unchanged at `/enrolment/v1/profile` and display the pinned `h2a cluster enroll` command in the authenticated empty state.
- [x] Accept optional `workspaceId` on catalogue rows, verify membership and access via the Sentropic API authority, omit unverified rows, and group sessions by verified Sentropic workspace.
- [x] Mount service-authenticated, tenant-bound `GET /api/v1/workspaces/:id/remote-verify` and wire fail-closed `verifyWorkspace` through `createRemoteServer` and `main.ts`.
- [x] Resolve `REMOTE_API_BEARER_TOKEN_REF` through `credentialFile` (env key without `_REF`, never Secret name) and move `src/server/remote.ts` to `addedAfterRelocation` in `equivalence.json`.
- [x] Record the 6 shared-catalogue interop cases in `expected-failures.json` (option b: harness emission of workspaceId pending, tracked with the harness conductor; no production fail-closed bypass) and document `deploy/k8s/base` `REMOTE_API_BASE_URL` / `REMOTE_API_BEARER_TOKEN_REF` hand-off to `sentropic-apps`.
- [x] Set `INTEROP_STRICT=0` on both `ci.yml` `validate-remote` `test-remote-interop` (`.github/workflows/ci.yml:1959`) and `publish-remote-image` `test-remote-interop` (`.github/workflows/ci.yml:3126`) per owner ruling 2 (2026-12-20), keeping exact-text matching in `expected-failures.json` so any other failure or changed message still blocks CI and publication (single removal condition: H2A PR-H1 published + interop pin bump → both back to strict), and document the operational gap: IdP `client_credentials` tokens default to 900 s (`api/src/config/env.ts:169`, `packages/auth-hono/src/oauth/token-handler.ts:15,394`, `packages/auth-hono/README.md:220,269`), so a static `REMOTE_API_BEARER_TOKEN` Secret read once at startup (`packages/remote/src/main.ts:955-962`, `packages/remote/src/server/workspace-verifier.ts:34`) cannot stay valid; the site needs automatic token refresh (or a long-lived service credential) and `KNOWN_SERVICE_CLIENT_SCOPES` (`api/src/services/auth/service-client-provisioning.ts:9-17`) lacks `remote:workspace-verify` (not implemented in this PR).
- [x] Guard `deploy-preprod` behind `vars.LEGACY_DEPLOY_PREPROD == 'enabled'` (absent by default → skipped) per owner order (BR1294-EX2), forward `vars.LEGACY_DEPLOY_PREPROD` into `CI_SELECTION_CONTEXT` so `ci-gate` expects the skip, and update the CI selection/contract tests without touching any publish or receipt job.
- [ ] Verify final PR checks and review.
