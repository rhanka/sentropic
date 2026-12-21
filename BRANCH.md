# Feature: Remote API workspace-verifier token refresh

## Objective
Replace the read-once static `REMOTE_API_BEARER_TOKEN_REF` bearer token in `@sentropic/remote` with an in-process `client_credentials` token source reusing `@sentropic/auth-client` (60 s refresh skew, 401 clearCache + single retry, fail-closed on errors).

## Scope / Guardrails
- Scope limited to `packages/remote/**`, root `package-lock.json`, and `BRANCH.md`.
- No `deploy/` overlay or Kubernetes manifest changes; no secret values read, printed, or created.
- Make-only workflow, no direct Docker commands.
- `ENV=test-remote-token-src` always passed as the last argument to `make`.
- Zero Python; no real sleeps or timeout increases in tests.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `Makefile` (exception `BR1308-EX1`)
  - `package-lock.json`
  - `packages/remote/CHANGELOG.md`
  - `packages/remote/Makefile`
  - `packages/remote/equivalence.json`
  - `packages/remote/package.json`
  - `packages/remote/package-lock.json`
  - `packages/remote/scripts/candidate-gate.sh`
  - `packages/remote/src/config/startup.ts`
  - `packages/remote/src/main.ts`
  - `packages/remote/src/server/workspace-verifier.ts`
  - `packages/remote/tests/workspace-catalogue.test.ts`
  - `packages/remote/tests/workspace-verifier.test.ts`
  - `scripts/ci/compatibility-classifier.mjs` (exception `BR1308-EX1`)
  - `scripts/ci/compatibility-classifier.test.mjs` (exception `BR1308-EX1`)
  - `scripts/ci/consumer-contracts.mjs` (exception `BR1308-EX1`)
  - `scripts/ci/consumer-contracts.test.mjs` (exception `BR1308-EX1`)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `deploy/**`
  - `packages/remote/deploy/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- `acknowledge`: `REMOTE_API_BEARER_TOKEN_REF` has zero external callers in the repository (grep across `packages/remote`, `api`, `deploy`, `docs`). Per the no-legacy-fallback rule, it is removed rather than kept as a fallback.
- `acknowledge`: `REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY=true` is a gate-only opt-in set solely by `packages/remote/scripts/candidate-gate.sh`. Outside that flag, `REMOTE_API_BASE_URL` without client credentials fails closed at startup.
- `acknowledge`: Preprod split topology names (no secret values): `REMOTE_API_BASE_URL` and `REMOTE_API_RESOURCE_URI` = `https://preprod.sentropic.sent-tech.ca`; `REMOTE_API_ISSUER_URL` = `https://preprod.auth.sent-tech.ca` (token endpoint defaults to `${REMOTE_API_ISSUER_URL}/api/v1/auth/oauth/token`, matching the standalone IdP mount; `REMOTE_API_TOKEN_ENDPOINT` overrides it for co-located topologies).
- `acknowledge`: Follow-up lots (outside this branch): (1) API-side addition of `'remote:workspace-verify'` to `KNOWN_SERVICE_CLIENT_SCOPES` in `api/src/services/auth/service-client-provisioning.ts`; (2) governed service client registration via `make oauth-register-service-client-job` and `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON` config; (3) preprod Remote config overlay update rendered and rolled by `stp-apps`; (4) bounding the token mint call inside the 2 s verifier timeout budget (review finding 4); (5) lazy secret re-read on rotation or documenting restart-on-rotation in the runbook (review finding 5).
- `BR1308-EX1` (exception for `Makefile` and `scripts/ci/{compatibility-classifier,consumer-contracts}{,.test}.mjs`):
  - Reason: Merge train CI run 50870629974 failed `consumer-contracts` after merging `origin/main` because (a) `compatibility-classifier.mjs` did not recognize standalone `packages/<slug>/package-lock.json` for known libraries (`packages/remote/package-lock.json` classified as `unknown`), and (b) `ci-affected-set.mjs` semantically diffs root `package-lock.json` (selecting only `remote=true`), while `compatibility-classifier.mjs` unconditionally classified `package-lock.json` as `root-lock-toolchain` (`full`).
  - Impact: `compatibility-classifier.mjs` recognizes standalone `package-lock.json` for known libraries and scopes root `package-lock.json` off `root-lock-toolchain` ONLY when `lockfileAffected` proves every affected workspace is an owned private zero-edge library with zero consumers and root `package.json` is unchanged; `consumer-contracts.mjs --verify` accepts optional `--base-lock`, `--head-lock`, and `--root` (failing closed whenever absent) and includes scoped lock slugs in required validations; `Makefile` line 1335 passes the already-prepared `/verify/base/package-lock.json` and `/workspace/package-lock.json`. All other lockfile changes remain `root-lock-toolchain` (`full`).
  - Rollback: Revert the Lot 8 commits (`compatibility-classifier`, `consumer-contracts`, and `Makefile` line 1335).

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: Single contained bugfix in `packages/remote`.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md` and `STUDY.md` (§1, §2, §4).
  - [x] Verify branch `fix/remote-api-token-refresh` at `917e49c0c`.
  - [x] Capture `packages/remote/Makefile` targets and env mapping (`ENV=test-remote-token-src`).
  - [x] Grep repository for `REMOTE_API_BEARER_TOKEN_REF` callers (none outside `packages/remote`).
  - [x] Confirm scope boundaries (`Allowed/Forbidden/Conditional`).

- [x] **Lot 1 — Dependency, lockfiles, and version bump**
  - [x] Add `@sentropic/auth-client` exact pin (`0.2.0`) to `packages/remote/package.json` and bump version `0.1.0` -> `0.1.1`.
  - [x] Add `packages/remote/CHANGELOG.md`.
  - [x] Add `packages/auth-client` sibling to `test-remote-workspace` in `packages/remote/Makefile`.
  - [x] Regenerate `packages/remote/package-lock.json` via `make -f packages/remote/Makefile lock-remote ENV=test-remote-token-src`.
  - [x] Regenerate root `package-lock.json` via `make lock-root ENV=test-remote-token-src`.

- [x] **Lot 2 — TDD RED tests**
  - [x] Add `packages/remote/tests/workspace-verifier.test.ts` covering: token refresh inside 60 s skew (fake clock + injectable fetch), 401 -> `clearCache()` + single retry -> `null` if retry fails, mint endpoint down / `invalid_client` -> `null` with no throw, custom `tokenEndpoint` vs derived endpoint.
  - [x] Update `packages/remote/tests/workspace-catalogue.test.ts` config validation tests for `REMOTE_API_CLIENT_ID`, `REMOTE_API_CLIENT_SECRET_REF`, `REMOTE_API_TOKEN_ENDPOINT`, removal of `REMOTE_API_BEARER_TOKEN_REF`, and existing fail-closed tests unchanged.
  - [x] Run scoped tests to verify RED failure before implementation.

- [x] **Lot 3 — Implementation**
  - [x] Update `packages/remote/src/server/workspace-verifier.ts`: async-capable `bearerToken`, optional `onUnauthorized` hook with single retry on 401, and `createApiTokenSource` helper using `@sentropic/auth-client` `createAuthClient` (`refreshSkewSeconds: 60`, scope `remote:workspace-verify`).
  - [x] Update `packages/remote/src/config/startup.ts`: replace `REMOTE_API_BEARER_TOKEN_REF` with `REMOTE_API_CLIENT_SECRET_REF` in `optionalSecretReferenceKeys`.
  - [x] Update `packages/remote/src/main.ts`: validate `REMOTE_API_CLIENT_ID`, `REMOTE_API_CLIENT_SECRET_REF`, `REMOTE_API_TOKEN_ENDPOINT`; remove `REMOTE_API_BEARER_TOKEN_REF`; wire `createApiTokenSource` into `createApiWorkspaceVerifier`; preserve fail-closed behavior when absent.
  - [x] Update `packages/remote/equivalence.json` to list `tests/workspace-verifier.test.ts`.

- [ ] **Lot 4 — Verification & PR**
  - [x] Run `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-token-src`.
  - [x] Run `make -f packages/remote/Makefile lint-remote ENV=test-remote-token-src`.
  - [x] Run `make -f packages/remote/Makefile test-remote ENV=test-remote-token-src`.
  - [x] Run `make -f packages/remote/Makefile test-remote-workspace ENV=test-remote-token-src`.
  - [x] Run `make scope-check`.
  - [ ] Push branch and open PR `"fix(remote): refresh the API workspace-verifier token with client credentials"`.
  - [ ] Cleanup: `make down ENV=test-remote-token-src` and `make clean-node-modules ENV=test-remote-token-src`.

- [x] **Lot 5 — PR #1308 review fix round (RED tests)**
  - [x] Update `packages/remote/tests/workspace-verifier.test.ts` for split `issuerUrl`/`resourceUri` topology (default IdP `/api/v1/auth/oauth/token`, explicit override) and concurrent single-flight minting.
  - [x] Update `packages/remote/tests/workspace-catalogue.test.ts` for `REMOTE_API_ISSUER_URL`, `REMOTE_API_RESOURCE_URI`, token-endpoint origin consistency, and fail-closed startup when `REMOTE_API_BASE_URL` lacks credentials unless `REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY=true`.
  - [x] Run scoped tests to confirm RED failure before implementation.

- [x] **Lot 6 — PR #1308 review fix round (implementation)**
  - [x] Update `packages/remote/src/server/workspace-verifier.ts`: accept `issuerUrl` and `resourceUri`, derive `${issuerUrl}/api/v1/auth/oauth/token` by default (never from `apiBaseUrl`), and single-flight concurrent mint requests.
  - [x] Update `packages/remote/src/main.ts`: validate `REMOTE_API_ISSUER_URL`, `REMOTE_API_RESOURCE_URI`, `REMOTE_API_TOKEN_ENDPOINT` origin consistency, and `REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY`; fail closed at startup when `REMOTE_API_BASE_URL` lacks credentials without the gate-only flag.
  - [x] Update `packages/remote/scripts/candidate-gate.sh` to set `REMOTE_API_ALLOW_UNAUTHENTICATED_VERIFY=true` for the local browser gate.
  - [x] Update `packages/remote/CHANGELOG.md` for the split topology and startup fail-closed posture.

- [ ] **Lot 7 — PR #1308 review fix round (verification & push)**
  - [x] Re-run `typecheck-remote`, `lint-remote`, `test-remote`, `test-remote-workspace`, and `make scope-check`.
  - [ ] Push to `origin/fix/remote-api-token-refresh` (no force) and report.

- [ ] **Lot 8 — PR #1308 merge-train fix round 2 (`consumer-contracts`)**
  - [x] Reproduce `consumer-contracts-verify` failure locally against `9828fc243..68e9b2e639`.
  - [x] Add RED tests in `scripts/ci/compatibility-classifier.test.mjs` for standalone package lockfile and scoped root `package-lock.json` diffs.
  - [x] Recognize standalone `packages/<slug>/package-lock.json` for known libraries and scope root `package-lock.json` via `lockfileAffected` only for owned private zero-edge libraries in `scripts/ci/compatibility-classifier.mjs`.
  - [x] Pass `--base-lock`, `--head-lock`, `--root` from `Makefile` `consumer-contracts-verify` into `scripts/ci/consumer-contracts.mjs --verify` with CLI regression tests in `scripts/ci/consumer-contracts.test.mjs`.
  - [x] Run `test-ci-compatibility`, `test-ci-consumer-contracts`, `test-ci-installed-tuple`, `test-publishable-manifests`, `consumer-contracts-verify`, and `make scope-check`.
  - [ ] Commit atomically and push to `origin/fix/remote-api-token-refresh` (no force).
