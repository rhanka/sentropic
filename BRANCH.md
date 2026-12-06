# Feature: `@sentropic/auth-hono/site-login` + request-bound `POST /auth/step-up` (`M-SEN-1` / `RM-L` part 2)

## Objective
Ship the shared site login module (`get /auth/login`, `GET /auth/callback`, `POST /auth/logout`, `GET /auth/session`, `authorizeWebSocket`) plus the in-session request-bound `POST /auth/step-up` with single-use `jti` step-up proofs, published as `@sentropic/auth-hono@0.19.0`.

## Scope / Guardrails
- Scope limited to `packages/auth-hono/**` (site-login module, tests, package manifest) plus this `BRANCH.md`.
- No migration, no API/UI change, no deployment change in this branch.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree `tmp/m-sen1`.
- Tests run on a dedicated environment (`ENV=test-monday-site-login`), never on `ENV=dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/auth-hono/src/site-login/**`
  - `packages/auth-hono/tests/site-login.spec.ts`
  - `packages/auth-hono/tests/site-login-step-up.spec.ts`
  - `packages/auth-hono/tests/site-login-package.spec.ts`
  - `packages/auth-hono/tests/__fixtures__/site-login/**`
  - `packages/auth-hono/package.json`
  - `packages/auth-hono/README.md`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/**`
  - `ui/**`
  - `packages/cluster-mesh/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRMS1-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `attention`: the conductor contract names `purpose: "operate-acquire"` (Monday option B) while spec r17 §6.3 clause 12 only names `enrol-approve` and `anomaly-step-up`. Implementation keeps the union `'operate-acquire' | 'enrol-approve' | 'anomaly-step-up'` and never accepts `site-login` as a proof, as instructed by the addendum.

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
- Rationale: one package, one publication, one PR.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI in this branch: UAT is limited to the packed tarball import check (`make pack-auth-hono`).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md` and the build brief with its addendum.
  - [x] Verify worktree branch `feat/auth-hono-site-login-stepup` before any work.
  - [x] Capture Makefile targets needed for debug/testing (`typecheck-auth-hono`, `test-auth-hono`, `build-auth-hono`, `pack-auth-hono`, `scope-check`).
  - [x] Define environment mapping: `ENV=test-monday-site-login`.
  - [x] Confirm scope and guardrails.

- [x] **Lot 1 — Base site login module**
  - [x] Red behavioural tests for login and exact-origin guard (`tests/site-login.spec.ts`).
  - [x] Red behavioural tests for callback, session and logout (`tests/site-login-callback.spec.ts`, `tests/site-login-logout.spec.ts`).
  - [x] Types, AES-256-GCM cookie seal, exact-origin guard.
  - [x] OIDC discovery/PKCE client and EdDSA JWKS token verifier.
  - [x] Hono router and handle.
  - [ ] Lot gate:
    - [x] `make typecheck-auth-hono ENV=test-monday-site-login`
    - [x] `make test-auth-hono SCOPE=packages/auth-hono/tests/site-login.spec.ts ENV=test-monday-site-login`

- [x] **Lot 2 — Request-bound step-up**
  - [x] Red behavioural tests per step-up error code and proof single-use (`tests/site-login-step-up.spec.ts`).
  - [x] `POST /auth/step-up`, callback continuation, `stepUpProof` minting, `consumeStepUpProof` and `StepUpJtiStore` port.
  - [ ] Lot gate:
    - [x] `make test-auth-hono SCOPE=packages/auth-hono/tests/site-login-step-up.spec.ts ENV=test-monday-site-login`

- [x] **Lot 3 — Package publication surface**
  - [x] `./site-login` export map and version `0.19.0`.
  - [x] Package spec test (export map, version, packed dist import).
  - [ ] Lot gate:
    - [x] `make test-auth-hono SCOPE=packages/auth-hono/tests/site-login-package.spec.ts ENV=test-monday-site-login`
    - [x] `make build-auth-hono ENV=test-monday-site-login`
    - [x] `make pack-auth-hono ENV=test-monday-site-login`

- [x] **Lot 4 — Final validation**
  - [x] `make scope-check ENV=test-monday-site-login`
  - [x] `make test-auth-hono ENV=test-monday-site-login` (only the site-login specs, per lane rules)
  - [x] `packages/auth-hono/package.json` version is `0.19.0`, strictly greater than the published npm version
  - [x] Push branch and open PR (no merge) — PR #1148
  - [x] REPORT.md and DONE written in `.tmp/remote-build/m-sen1`/

- [ ] **Lot 5 — ADDENDUM-r3 (Δ5/Δ6/Δ7), BRIEF-r4** (merged `origin/main` first)
  - [ ] Red tests Δ5 (`beginStepUp`, `stepUpInitiation: 'programmatic'` → `404 step_up_route_disabled`).
  - [ ] Red tests Δ6 (`PASSKEY_FRESH_ACR`, `acr: 'passkey-fresh'` refused at login and step-up) + Δ7 (`revokeStepUpAuthorizations`).
  - [ ] Implement Δ5 + Δ6 + Δ7 in `src/site-login/{types,router,index}.ts`; gates: typecheck, `test-auth-hono`, build, pack, scope-check (`ENV=test-monday-site-login`).
  - [ ] Push (non-force); REPORT.md r3 section + DONE-r4 in `.tmp/remote-build/m-sen1/`; remove BRANCH.md in a last commit.
