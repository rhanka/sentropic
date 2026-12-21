# Feature: Node 26 compatibility and base-images dispatcher (PR1)

## Objective
Wire the `rhanka/base-images` reusable dispatcher (dry-run) with a base-image guard test, and land Node 26 compatibility without rebasing application images yet (review PR plan items 0 and 1).

## Scope / Guardrails
- Scope limited to PR plan items 0 and 1 from `REVIEW-opus55.md`.
- No application image rebases (`scw-tem-mock`, `auth-idp/web`, `e2e`, `ui`, `api`, `sandbox-node`).
- Published package `engines` stay unchanged.
- Make-only workflow, Docker-first, `DOCKER_CONTEXT=kiri`, `ENV=test-node26` last.
- Ports: `API_PORT=9741 UI_PORT=6041 MAILDEV_UI_PORT=1741`.
- Atomic commits <=150 lines; selective `git add` then separate `make commit MSG="..."`.
- Zero Python; zero attribution trailers; never rebase/force.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/check-base-images.mjs`
  - `scripts/ci/check-base-images.test.mjs`
  - `scripts/ci/base-images-allowlist.json`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/package-qualification-dag.test.mjs`
  - `scripts/ci/seat-custody/Makefile`
  - `scripts/ci/seat-custody/package.json`
  - `scripts/ci/tool-locks.json`
  - `scripts/publish-api-image.sh`
  - `scripts/security/hono-node-server-image.sh`
  - `.security/ci-lockfile-installs.mk`
  - `packages/skills/package.json`
  - `package-lock.json`
  - `packages/cluster-mesh/packaging.mk`
  - `packages/local-scheduler/Dockerfile.systemd-ci`
  - `apps/auth-idp/web/Dockerfile`
  - `deploy/ci/idp-identity-sync/workflow.selftest.mjs`
  - `deploy/ci/preprod-a4/targets.mk`
  - `packages/cluster-mesh/tests/**`
  - `packages/local-scheduler/package.json`
  - `packages/local-scheduler/src/allowlist.ts`
  - `tools/memory-mcp-l5/tests/lock-fingerprint.test.mjs`
  - `tools/memory-mcp-l5/artifacts/**`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/Dockerfile`
  - `ui/Dockerfile`
  - `e2e/Dockerfile`
  - `tools/scw-tem-mock/Dockerfile`
  - `apps/sandbox-node/k8s/Dockerfile`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile`
  - `.github/workflows/**`
- **Exception process**:
  - [x] `BRN26-EX1` — `Makefile`: switch runner/lock image variables to `ghcr.io/rhanka/base/node-dev:26`, bump `isolated-vm@6.1.2` to `isolated-vm@7.0.2`, add `LOCAL_SCHEDULER_SYSTEMD_NODE_IMAGE`, add `-u 0:0` on `ci-dossier-tools` chown, and wire `check-base-images`. Rationale: make-only rule and PR1 scope. Impact: matches CI `global` filter. Rollback: `git revert`.
  - [x] `BRN26-EX2` — `.github/workflows/**`: add `.github/workflows/base-images-dispatch.yml`, wire `check-base-images` in `validate-publishable-manifests`, add the Node 24.15 consumer leg in `validate-cluster-mesh`, and bump `actions/setup-node` to `'26'` in `email-code-hmac-secret.yml`, `idp-session-secret.yml`, `idp-workload-secret.yml`. Rationale: PR1 scope items 0 and 1. Impact: CI workflows only. Rollback: `git revert`.

## Feedback Loop
- [x] `BRN26-EX1` (`acknowledge`): `Makefile` authorized by owner task prompt.
- [x] `BRN26-EX2` (`acknowledge`): `.github/workflows/**` authorized by owner task prompt.
- [x] `BRN26-PROBE-1` (`acknowledge`): `buffer-equal-constant-time@1.0.1` probed on `ghcr.io/rhanka/base/node-dev:26` (`v26.15.0`): `require("buffer").SlowBuffer` is `undefined`; direct `require("buffer-equal-constant-time")` throws `TypeError: Cannot read properties of undefined (reading 'prototype')` at `index.js:37:35`. Sole dependent in `package-lock.json` and `api/package-lock.json` is `jwa@2.0.1`, which guards behind `'timingSafeEqual' in crypto` and never loads `buffer-equal-constant-time` on Node 26 (`require("google-auth-library")`, `require("jws")`, and `jwa("HS256").verify(...)` all pass). No newer npm release exists (`1.0.1` is latest); no unvetted override added.
- [x] `BRN26-PROBE-2` (`acknowledge`): `isolated-vm@7.0.2` tested on `ghcr.io/rhanka/base/node-dev:26` (`v26.15.0`) with `--ignore-scripts` and zero Python: prebuilds include `abi137` and `abi147` for both `glibc` and `musl` on `linux-x64`; `evalSync("1+2")` returns `3`.
- [x] `BRN26-L5-1` (`acknowledge`): `MEMORY_L5_NODE_IMAGE` stays frozen at `node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6` per `spec/evidence/memory-mcp-l5/l0-freeze.json` and `tools/memory-mcp-l5/runtime.mjs`. `IDP_SYNC_NODE_IMAGE` stays pinned to `node:24-bookworm-slim` for `deploy/ci/idp-identity-sync/idp-sync.selftest.mjs:333`.
- [x] `BRN26-Q0-1` (`acknowledge`): Verified `@sentropic/engram-live@0.2.0-pre.1` inside `make test-cluster-mesh SCOPE=tests/storage/qualification-q0.spec.ts ENV=test-node26` with `8c25f7e9c7`'s `qualification-fixture.ts` restored: `createSafeGitExecutor({ gitExecutable: gitBin })` throws `Error: live-git: a resolved Git executable path is required` at `dist/git-executor.js:215:15` because `SafeGitOptions` expects `{ gitPath: string }`, and `SafeGitExecutor` (`probe`, `run`, `blame`, `assertNoConfigIncludes`, `probeNoConfigIncludes`) does not implement `GitProcessPort.start(launch: GitLaunch)`. On `node:24-bookworm-slim`, `git` was absent so `detectGitExecutable()` returned `null`; on `base/node-dev:26`, `/usr/bin/git` is present and exposes the broken branch removed in `3ac73dc025`.
- [x] `BRN26-SIZE-1` (`acknowledge`): Mechanical regeneration commits `b848680987` and `a50226d6b0` (`tools/memory-mcp-l5/artifacts/**`) and single-concern Makefile uid passthrough commit `886c10d40b` exceed the 150-line guideline as generated/mechanical changes.
- [x] `BRN26-SCOPE-1` (`acknowledge`): Per sentropic-apps move order, `scripts/publish-api-image.sh:13` default bump was reverted; `api/Dockerfile` and `ui/Dockerfile` allowlist entries remain (required for guard to pass on `main`) with `owner: "sentropic-apps legacy move"`. `HONO_NPM_IMAGE` (`Makefile:758`) and `scripts/security/hono-node-server-image.sh` only mount npm read-only for inspection (and power `test-security-sca-gate*` and `test-%-security-sca`); they do not change the api production artifact.

## AI Flaky tests
- [x] None declared.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: Single PR1 branch `feat/node26-compat` covering items 0 and 1.

## UAT Management (in orchestration context)
- [x] Not applicable (no UI surface changes).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/node26-compat` at `origin/main` (`c5d109b613`).
  - [x] Probe `isolated-vm@7.0.2` and `buffer-equal-constant-time@1.0.1` on `base/node-dev:26` (`v26.15.0`).
  - [x] Declare `BRN26-EX1` and `BRN26-EX2` scope exceptions.
  - [x] Confirm `ENV=test-node26`, `API_PORT=9741`, `UI_PORT=6041`, `MAILDEV_UI_PORT=1741`, `DOCKER_CONTEXT=kiri`.

- [x] **Lot 1 — Base-images dispatcher and guard (item 0)**
  - [x] Add `.github/workflows/base-images-dispatch.yml` (cron `41 6 * * *`, `workflow_dispatch`, `dry-run: true`).
  - [x] Add `scripts/ci/base-images-allowlist.json`, `scripts/ci/check-base-images.mjs`, `scripts/ci/check-base-images.test.mjs`.
  - [x] Pin `apps/auth-idp/web/Dockerfile` existing `node:24-alpine` tag to digest (no rebase to Node 26).
  - [x] Pin `packages/local-scheduler/Dockerfile.systemd-ci` default `NODE_IMAGE` to existing Debian digest.
  - [x] Wire `check-base-images` in `Makefile` and `.github/workflows/ci.yml`.
  - [x] Lot gate: `make check-base-images ENV=test-node26`.

- [x] **Lot 2 — Node 26 compatibility without image rebases (item 1)**
  - [x] Upgrade `isolated-vm` `6.1.2` to `7.0.2` in `packages/skills/package.json`, `package-lock.json`, `Makefile`, and `scripts/ci/tool-locks.json`.
  - [x] Add `LOCAL_SCHEDULER_SYSTEMD_NODE_IMAGE` in `Makefile` for `systemd-ci`.
  - [x] Move runner and lock images to `ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd`.
  - [x] Add Node 24.15 consumer leg next to Node 22 leg in `validate-cluster-mesh` and update `scripts/ci/package-qualification-dag.test.mjs`.
  - [x] Bump `actions/setup-node` to `'26'` in `email-code-hmac-secret.yml`, `idp-session-secret.yml`, `idp-workload-secret.yml`.
  - [x] Update `scripts/ci/seat-custody/package.json` and `scripts/ci/seat-custody/Makefile`.
  - [x] Lot gate:
    - [x] `ci-lockfile-installs.test.mjs` (31/31 pass on Node 26; `buildx` activity dir read-only in sandbox)
    - [x] `make typecheck-skills ENV=test-node26`
    - [x] `make test-skills ENV=test-node26` (136/136 pass)
    - [x] `make test-publishable-manifests ENV=test-node26` (163/163 pass)
    - [x] `make test-ci-package-qualification-dag ENV=test-node26`
    - [x] `make test-ci-static test-ci-expected-results ENV=test-node26` (12/12 + 30/30 pass)
    - [x] `make test-ci-seat-contract ENV=test-node26` (101/102; unrelated `security-report-control.yml` preflight check, `base-images-dispatch.yml` passes)

- [ ] **Lot 3 — L5 fingerprint & final validation**
  - [x] Update `tools/memory-mcp-l5/tests/lock-fingerprint.test.mjs` and regenerate `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json` (`85d9cc71...`).
  - [x] Run `make check-base-images ENV=test-node26` (7/7 pass) and `check-no-python` (13/13 pass, zero Python).
  - [x] Confirm published package `engines` are unchanged (only `packages/skills/package.json` `isolated-vm: 6.1.2 -> 7.0.2`).
  - [ ] Push branch, open PR to `main`, drive CI to fully green.
