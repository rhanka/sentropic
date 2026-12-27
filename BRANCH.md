# Fix: joint image follows the preproduction Remote image

## Objective

- [x] Pin the joint image to the Remote image that preproduction runs, so that the shared Pages and Remote service does not move Remote back.

## Scope / Guardrails

- [x] Work on `fix/joint-remote-pin`, based on main `4d2f630a6b`.
- [x] Change the pin and the stop contract it carries, nothing else.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `apps/joint/Dockerfile`
  - [x] `apps/joint/image.mk`
  - [x] `apps/joint/tests/image/smoke.test.ts`
  - [x] `packages/remote/scripts/candidate-gate.sh`
  - [x] `packages/remote/tests/interop-gate/cases.ts`
  - [x] `packages/remote/tests/interop-verdict.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`

## Feedback Loop

- [ ] `attention`: a check that reports a joint pin older than the deployed Remote image needs the deployment repository as its reference. Follow up there.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**

## Plan / Todo (lot-based)

- [x] **Lot 1 — Pin and stop contract**
  - [x] Pin commit `69f27f2940` with digest `sha256:7dc33401`.
  - [x] Remove the stop contract that only the former image needed.
  - [x] Expect each function tree at the cluster-mesh version of its own lock.
  - [x] Run `make -f packages/remote/Makefile test-remote SCOPE=tests/interop-verdict.test.ts ENV=test-joint-pin`.
- [ ] **Lot 2 — CI**
  - [ ] `validate-joint` passes, including the registry check of the commit and digest, the browser gate and the workstation gate.
