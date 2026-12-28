# feat(remote): verify pair confirmations and fence first sends by writer lease

## Objective
- [x] Keep site confirmation separate from transport, enrollment and the per-effect lease.
- [x] Persist one workspace decision at a time and reserve a private thread for an opaque h2a #1185 run.
- [x] Require an owner passkey bound to one anomaly snapshot or one enrollment revocation.
- [x] Extend #1281 with the existing Cluster Mesh signed status and refresh protocol.
- [x] Produce exact client profile bytes for h2a #1182 using the same destination as #1281.
- [x] Match h2a #1159 and #1160 using the shared signed ceremony and the dedicated Remote origin.

## Scope / Guardrails
- [x] Preserve protocol literals, owner controls, CSP and the existing workstation. Keep other services and empty-state commands unchanged.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
  - `packages/auth-hono/src/site-login/**`
  - `packages/auth-hono/tests/site-login-step-up.spec.ts`
  - `packages/auth-hono/package.json`
  - `package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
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

  - [x] BR1281-EX2 (2026-12-19, same conductor exception) — the owner revocation purpose requires auth-hono 0.19.4. Pin only the selected fixture and lock to the packed sibling to preserve the packaging gate. Roll both back to 0.19.3 with the revocation change.

## Feedback Loop
- [ ] Wire the authenticated exchange when h2a publishes increments 19, 20 and 25. The site cannot infer confirmation from a bare request or a catalogue row.
- [x] The conductor confirmed the nonce-free unknown poll result and authorized the missing denial purpose in auth-hono.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] Mono-branch on test-remote-enroll with ports 9611, 5911 and 1611.

## UAT Management (in orchestration context)
- [ ] On preprod, compare the CLI fingerprint and code, confirm with a passkey and check remote up. Repeat with denial.

## Plan / Todo (lot-based)
- [x] Record one scoped decision per reserved request in the rollout database and include it in migration-job-pg.test.ts.
- [x] Exercise agreement, conflict, replay, read-only policy and writer expiry in fixtures/enrollment-pg.ts.
- [x] Apply the site checks to h2a #1149 share revisions and #1151 grant and lease deadlines.
- [x] Run type checks, database, manifest and Remote suites.
- [x] Expose one pending workspace at a time to the signed-in owner and test create, link, cancel, origin and hold checks in enrollment-pg.ts.
- [x] Preserve per-workstation recovery and workspace checks in the same enrollment store.
- [x] Apply workspace and pair storage twice and cover backup counts in migration-job-pg.test.ts.
- [x] Serialize each decision with its active enrollment in workspace-decisions.ts.
- [x] Check scoped creation, explicit owner links and cancellation in fixtures/enrollment-pg.ts.
- [x] Check one-to-one run reservations, retries and conflicts with the migrated app role.
- [x] Separate the second workstation and workspace variables in the PostgreSQL fixture.
- [x] Offer the owner one workspace at a time in the bilingual workstation dialog. Check duplicate clicks in enrollment-ui.test.ts.
- [x] Keep workstation proposals and run reservations private pending the h2a request and consent contracts.
- [x] Keep the 0.19.4 archive pin with Artifacts 0.2.34 and Cluster Mesh 0.31.5 from #1285.
- [x] Integrate #1285 with the profile export and preserve owner verification instructions.
- [x] List owner workstations and reject a changed anomaly during review in enrollment-pg.ts.
- [x] Offer per-device verification and revocation in the signed-in shell.
- [x] Check the account dialog with enrollment-ui.test.ts.
- [x] Prove revocation rejects the old key and test expiry with an independent laptop.
- [x] Keep the exhaustive purpose check in step-up-auth-hono.test.ts.
- [x] Bind revocation proofs and preserve the verified issue time in auth-hono. Cover site-login-step-up.spec.ts.
- [x] Update the selected packaging fixture for the new auth-hono archive under BR1281-EX2.
- [x] Disconnect the affected trunk on an anomaly hold or owner revocation and check both in enrollment-pg.ts.
- [x] Mount owner-only verification and revocation under the shared mesh routes.
- [x] Exercise step-up and revocation with live site-login and PostgreSQL in fixtures/enrollment-pg.ts.
- [x] Integrate #1286 and preserve the distribution instructions alongside renewal.
- [x] Reject a signed status replay across processes and restrict opening to the mapped account.
- [x] Exercise signed status, challenge, refresh and replay in migration-job-pg.test.ts via fixtures/enrollment-pg.ts.
- [x] Bind lease deadlines to live service approval in enrollment-store.ts and trunk-v1.ts.
- [x] Verify the refresh key projection in credential-projection.test.ts.
- [x] Verify type checking, relocation and database gates with the deployment routes.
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
- [ ] Verify final PR checks and review.
