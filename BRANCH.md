# Feature: Read Remote answers through the shared voice chain

## Objective
- [x] Route Remote read-aloud from chat-ui through cluster-mesh to the device voice in llm-mesh.

## Scope / Guardrails
- [x] Build change 1 in `tmp/stp-engines`; preserve the Remote install integration and the reviewed reading behavior.
- [x] GitHub runs builds and tests. Keep PR 1475 in draft with at most three pushes for the review fixes and no timeout increases.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/llm-mesh/**`
  - `packages/cluster-mesh/**`
  - `packages/chat-ui/**`
  - `packages/remote/**`
  - `package-lock.json`
  - `api/package-lock.json`
  - `ui/package-lock.json`
  - `packages/pages/tests/fixtures/any-page/gestures.ts`
  - `packages/pages/tests/public-rules-load.test.ts`
  - `packages/chat-core/**`
  - `packages/llm-gateway/**`
  - `api/tests/unit/gateway-package-version.test.ts`
  - `scripts/ci/ci-dag.test.mjs`
  - `scripts/ci/package-candidate.mjs`
  - `scripts/ci/package-candidate.test.mjs`
  - `scripts/ci/package-qualification-dag.test.mjs`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `scripts/ci/tested-tree.test.mjs`
  - `Makefile`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record any exception in Feedback Loop with rationale, impact and rollback.

## Feedback Loop
- [x] Align the llm-mesh 0.38.25 candidate, lock entries, train fixtures and CI pins.
- [x] `BR1475-EX1` — Integrate the stp release-train changes in Makefile and the CI workflow and align their voice pins. Rollback: revert the stp integration and voice release pins together.
- [x] Merge the existing Remote install branch with its corrected French wording.
- [x] Integrate the Remote 0.57.1 install update, installed-app wording and test corrections from `1601f87e42`.
- [x] Address review C with reader, touch target and Android voice regression coverage.
- [x] Verify the speech control's touch-target class in the scoped CSS guard.
- [x] Pin the review C chat-ui archive digest from GitHub Actions run 53076368103.

## AI Flaky tests
- [x] Device speech does not use an AI provider.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**: one integrated change and PR, with the explicit install merge.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**: verify branch, read design and both reviews, and resolve the install merge.
- [x] **Lot 1 — Device voice and selection**
  - [x] Implement and export the llm-mesh device voice and update the catalogue.
  - [x] Cover device speech in `speech-voice.test.ts` and its package export.
  - [x] Select the browser voice in cluster-mesh and check both contracts in `read-aloud.ts` and `speech.spec.ts`.
- [x] **Lot 2 — Shared reader and controls**
  - [x] Move sentence extraction, reading state and shared controls to chat-ui.
  - [x] Cover reviewed reader behavior in `speech-reader.spec.ts` and check exports and version fixtures.
- [ ] **Lot 3 — Remote integration**
  - [x] Wire the shared controls and message adapters; update the build, image and dependency pins.
  - [ ] Verify `chat-speech.test.ts`, `chat-ui.test.ts`, `image-contract.test.ts`, `asset-fingerprints.test.ts` and the browser gate in CI.
  - [ ] On iPhone and Android, confirm initial sound, Stop and focus, hands-free draft deferral and backgrounding, and the 320 px layout.
- [ ] **Lot N — Final validation**
  - [x] Verify package versions and chat-ui archive digest.
  - [ ] Read PR 1475 CI and fix branch failures.
- [x] Join the final terminal branch `feat/stp-cli` (subscription sign-in and the gateway lock scan): one qualification cycle and one publication.
