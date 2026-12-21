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
  - `package-lock.json`
  - `packages/remote/CHANGELOG.md`
  - `packages/remote/Makefile`
  - `packages/remote/equivalence.json`
  - `packages/remote/package.json`
  - `packages/remote/package-lock.json`
  - `packages/remote/src/config/startup.ts`
  - `packages/remote/src/main.ts`
  - `packages/remote/src/server/workspace-verifier.ts`
  - `packages/remote/tests/workspace-catalogue.test.ts`
  - `packages/remote/tests/workspace-verifier.test.ts`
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
- `acknowledge`: Follow-up lots (outside this branch): (1) API-side addition of `'remote:workspace-verify'` to `KNOWN_SERVICE_CLIENT_SCOPES` in `api/src/services/auth/service-client-provisioning.ts`; (2) governed service client registration via `make oauth-register-service-client-job` and `REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON` config; (3) preprod Remote config overlay update rendered and rolled by `stp-apps`.
- `acknowledge`: `packages/remote` keeps `REMOTE_API_BASE_URL` optional without client credentials so the local browser gate (`scripts/candidate-gate.sh`) continues to work without auth; on real API endpoints, missing credentials fail closed with 401 -> `null`.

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

- [ ] **Lot 2 — TDD RED tests**
  - [ ] Add `packages/remote/tests/workspace-verifier.test.ts` covering: token refresh inside 60 s skew (fake clock + injectable fetch), 401 -> `clearCache()` + single retry -> `null` if retry fails, mint endpoint down / `invalid_client` -> `null` with no throw, custom `tokenEndpoint` vs derived endpoint.
  - [ ] Update `packages/remote/tests/workspace-catalogue.test.ts` config validation tests for `REMOTE_API_CLIENT_ID`, `REMOTE_API_CLIENT_SECRET_REF`, `REMOTE_API_TOKEN_ENDPOINT`, removal of `REMOTE_API_BEARER_TOKEN_REF`, and existing fail-closed tests unchanged.
  - [ ] Run scoped tests to verify RED failure before implementation.

- [ ] **Lot 3 — Implementation**
  - [ ] Update `packages/remote/src/server/workspace-verifier.ts`: async-capable `bearerToken`, optional `onUnauthorized` hook with single retry on 401, and `createApiTokenSource` helper using `@sentropic/auth-client` `createAuthClient` (`refreshSkewSeconds: 60`, scope `remote:workspace-verify`).
  - [ ] Update `packages/remote/src/config/startup.ts`: replace `REMOTE_API_BEARER_TOKEN_REF` with `REMOTE_API_CLIENT_SECRET_REF` in `optionalSecretReferenceKeys`.
  - [ ] Update `packages/remote/src/main.ts`: validate `REMOTE_API_CLIENT_ID`, `REMOTE_API_CLIENT_SECRET_REF`, `REMOTE_API_TOKEN_ENDPOINT`; remove `REMOTE_API_BEARER_TOKEN_REF`; wire `createApiTokenSource` into `createApiWorkspaceVerifier`; preserve fail-closed behavior when absent.
  - [ ] Update `packages/remote/equivalence.json` to list `tests/workspace-verifier.test.ts`.

- [ ] **Lot 4 — Verification & PR**
  - [ ] Run `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-token-src`.
  - [ ] Run `make -f packages/remote/Makefile lint-remote ENV=test-remote-token-src`.
  - [ ] Run `make -f packages/remote/Makefile test-remote ENV=test-remote-token-src`.
  - [ ] Run `make -f packages/remote/Makefile test-remote-workspace ENV=test-remote-token-src`.
  - [ ] Run `make scope-check`.
  - [ ] Push branch and open PR `"fix(remote): refresh the API workspace-verifier token with client credentials"`.
  - [ ] Cleanup: `make down ENV=test-remote-token-src` and `make clean-node-modules ENV=test-remote-token-src`.
