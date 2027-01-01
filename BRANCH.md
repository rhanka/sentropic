# Feature: Share again from the phone, workstation side

## Objective
- [ ] An authorized phone lists the unshared sessions of the workstation, shares them and withdraws them.
- [ ] The workstation takes every decision; the site only relays.

## Scope / Guardrails
- [x] Work only in `tmp/stp-cli` on branch `feat/remote-phone`, based on `feat/remote-kept-shares`.
- [x] No docker, npx, dependency installation, build or test run on this machine; GitHub runs them.
- [x] At most 260 lines of product code; no Python, no longer timeout.
- [x] Versions, pins and lock files are set by the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/remote/src/server/enrollment-routes.ts` (BR-CLUSTER-ENROLL-EX1)
  - [x] `packages/remote/src/config/client-profile.ts` (BR-CLUSTER-ENROLL-EX1)
  - [x] `packages/remote/deploy/README.md` (BR-CLUSTER-ENROLL-EX1)
  - [x] `packages/remote/src/ui/**` (BR-FIX-SCREENS-EX1)
  - [x] `packages/remote/tests/**` (BR-FIX-SCREENS-EX1)
  - [x] `apps/instance/**`
  - [x] `apps/auth-idp/**` (BR-CLUSTER-ENROLL-EX2)
  - [x] `api/src/config/env.ts`, `api/src/services/auth/**`, `api/src/scripts/oauth-provision-client-documents.ts`, `api/tests/**` (BR-CLUSTER-ENROLL-EX2)
  - [x] `packages/remote/Makefile`, `packages/remote/scripts/**`, `packages/remote/src/main.ts`, `packages/remote/src/config/startup.ts` (BR-CLUSTER-ENROLL-EX2)
  - [x] `scripts/ci/compatibility-classifier.test.mjs` (BR-CLUSTER-ENROLL-EX2)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `package-lock.json` (conductor only)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] BR-CLUSTER-ENROLL-EX1 — The workstation enrollment order authorizes the Remote ceremony route. Impact is scoped to workstation OAuth at ceremony open and workstation enrollment instructions. Rollback is to revert the route change.

- [x] BR-CLUSTER-ENROLL-EX2 — The order for the workstation sign-in by configuration authorizes the sign-in service, both Remote servers and their tests. Impact: one optional variable per side, no change when absent. Rollback: remove the site option, set the service variable to an empty array, then revert.

- [x] BR-FIX-SCREENS-EX1 — Conductor order authorizes the phone screen follow-up on the integrated branch. Impact: site UI and regression tests. Rollback: revert the phone screen follow-up commits.

## AI Flaky tests
- [x] No AI test touched.

## Orchestration Mode (AI-selected)
- [x] **Multi-branch** (the site branch merges into this one before the single pull request).

## UAT Management (in orchestration context)
- [ ] One owner trial in preproduction, with the site side.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Shared types and vector (W1)**
  - [x] Closed bodies and guards in `src/trunk/phone.ts`, vector `tests/workstation/fixtures/phone-v1.json`.
  - [x] Tests of the vector and of every shape.
- [x] **Lot 2 — Permission of one phone (W2)**
  - [x] One-use code, stored key, fingerprint in `status`, with tests.
  - [x] Both ceremonies, verified on the workstation, with tests.
- [x] **Lot 3 — List, grant and withdrawal (W3)**
  - [x] Phone list, strict batch grant, withdrawal of exact grants.
- [x] **Lot 4 — Link (W4)**
  - [x] Numbers and permission of a phone.
  - [x] Order of a phone: list, share, withdraw.
  - [x] Dispatch on channel 0, worker guards.
  - [x] Tests of the permission, the list, the order and the link.
  - [x] Consumers of the trunk contract listed in the ownership closure.
  - [x] Suites that verify signatures run in `tests/phone`, in the lanes that install the verifier.
- [ ] **Lot 5 — Final validation**
  - [x] Draft pull request open, phone suites green on GitHub.
  - [ ] Root lock and selected fixture lock refreshed by the conductor, then all cluster-mesh jobs green.
- [ ] **Lot 6 — Phone screen follow-up**
  - [x] Update the English and French screen copy.
  - [x] Apply the phone panel state and focus transitions.
  - [x] Bind the panel and withdrawal controls to the displayed workstation.
  - [x] Cover panel outcomes and reconnection in the unit suite.
  - [x] Cover the 390 px phone flow in the browser gate.
  - [x] Preserve same-workstation steps during reconnect and report unreadable write confirmations as uncertain.
  - [x] Give the panel the page below 768 px, with aligned rows and plain buttons after a share.
  - [x] Accept an absent `REMOTE_V1_EXPIRES_AT` in the shared instance while keeping checks on given and empty values.
  - [x] Serve the account reader from cluster-mesh alone: the h2a server neither lists nor answers it.

- [ ] **Workstation enrollment command**
  - [x] Reproduce the missing CLI entry point and bearer refusal with local tests.
  - [x] Wire the CLI to profile discovery and the existing consent ceremony.
  - [x] Read the active enrollment in the interactive and automatic Remote start paths.
  - [x] Verify isolated enrollment, renewal, and replacement against the in-memory site.

- [x] **Workstation sign-in by configuration**
  - [x] Share the revocation of the grants of a withdrawn client.
  - [x] Write the workstation clients of the configuration when the sign-in service starts.
  - [x] Cover the variable, the rows and a full sign-in (PostgreSQL suites run on GitHub).
  - [x] Build the workstation profile of a site from its own settings, on both servers.
  - [x] Check that the site and its sign-in service agree before showing an address.
  - [x] State the values, the order of installation and the way back.

- [ ] **Corrections after the review of the sign-in by configuration**
  - [x] Stop the start when the client table cannot be read, a fresh database excepted.
  - [x] Revoke refresh tokens with the grants, own rows by exact id, compare every column.
  - [x] Share one rule of client ids between the site, its renderer and the single server.
  - [x] Report 407, 408 and 429 as unreachable, and prove the time limit.
  - [ ] State the steps before the installation and the way back.
