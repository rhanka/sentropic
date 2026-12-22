# Feature: JI-3 manifests of Pages and Remote in one pod

## Objective
Write and test the manifests that run both functions in the pod `remote` (design 3.1, 3.5 to 3.7, line 3 of 3.12, 5.5 "JI-3"; pull request B). Remote's own base, overlays and renders do not change.

## Scope / Guardrails
- Scope limited to the joint overlays, the two scripts that render and split a release, and their tests.
- No migration.
- Make-only workflow, no direct Docker commands, `DOCKER_CONTEXT=kiri`.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in the isolated clone `tmp/clones/joint-manifests`.
- Automated test campaigns run on `ENV=test-joint-manifests`, never on `ENV=dev`.
- In every `make` command, `ENV=<env>` is the last argument.
- No cluster access and no Secret value. The production overlay is a render only.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/remote/deploy/k8s/joint/**`
  - `packages/remote/deploy/k8s/overlays/joint-preprod/**`
  - `packages/remote/deploy/k8s/overlays/joint-prod/**`
  - `packages/remote/equivalence.json`
  - `packages/remote/scripts/render-activation.sh`
  - `packages/remote/scripts/preprod-release.ts`
  - `packages/remote/tests/joint-manifests.test.ts`
  - `packages/remote/tests/overlay-contract.test.ts`
  - `packages/remote/tests/activation-render.test.ts`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/remote/deploy/k8s/{base,db}/**`, `packages/remote/deploy/k8s/overlays/{preprod,prod}/**`
  - `packages/remote/src/**`, `packages/pages/**`, `apps/joint/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/remote/Makefile` (JI3-EX1)
- **Exception process**:
  - Declare exception ID `JI3-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] JI3-EX1 `attention`: `packages/remote/Makefile`, not named by the design. Reason: its render loop, its list of manifest suites and `render-remote-preprod` know the tiers `preprod` and `prod` only, so the new overlays could be neither tested nor released. Impact: two more tiers rendered, one more suite, and `TIER` accepted by `render-remote-preprod` (default unchanged). Rollback: revert the commit.
- [x] JI3-FB1 `clarification`: the settings of the joint program come from `feat/joint-host`. Checked by reading at `e7ffaed2f`: setting names, limits 448 and 256 MB, ports 8081 and 9091, and the meaning of the health answers match the manifests.
- [ ] JI3-FB2 `attention`: `apps/remote/scripts/split-release.mjs` of sentropic-apps refuses a joint render (more than one ConfigMap reference, two more objects), and its deploy workflow knows Remote alone. A renewal of Remote through that workflow would take Pages out of the pod. Until it is extended, preprod releases use `render-remote-preprod TIER=joint-preprod`. Extended in sentropic-apps#136, not merged; the README holds a check to run before any release meanwhile.
- [x] JI3-FB3 `clarification`: line C of `MOVE.md` in sentropic-apps reads the Deployment `pages`, which no longer exists after this roll. In preprod, line C comes first; it also ends the way back to the old home, which the conductor accepted.
- [x] JI3-FB4 `clarification`: the Pages Secrets are required or optional exactly as in the pod `pages`. A missing required Secret keeps the whole pod down, so `deploy/k8s/joint/README.md` lists the five names before the roll.
- [x] JI3-FB5 `clarification`: review of 22 December, findings F1 to F8 applied. DNS is pinned to `k8s-app: kube-dns` in the joint patch only, as the Pages policies of sentropic-apps do. The digests of the six renders of Remote alone are pinned in `tests/joint-manifests.test.ts`: a deliberate change of its manifests updates them.

## AI Flaky tests
- Not applicable: no AI test in this branch.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: this lane gives its head to the lane that assembles pull request B.

## UAT Management (in orchestration context)
- No UAT on this branch: it has no user surface. Acceptance happens in preprod (design 5.6, points 10 to 13).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the design, Remote's manifests and their suites.
  - [x] Confirm the clone, the branch and the ports `API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068`.
  - [x] Keep Remote's six renders of `e6819a744` for the byte comparison.
  - [x] Validate scope boundaries and declare exceptions.

- [x] **Lot 1 — Joint overlays and their release**
  - [x] `deploy/k8s/joint/`: Service `pages`, patches of the Deployment and of the network policy, way back to one function per pod.
  - [x] `deploy/k8s/overlays/joint-preprod/` and `deploy/k8s/overlays/joint-prod/`: Pages settings of each tier.
  - [x] `scripts/render-activation.sh` and `scripts/preprod-release.ts` accept the joint tiers.
  - [x] Lot gate:
    - [x] New test `packages/remote/tests/joint-manifests.test.ts`: closed list of differences with Remote alone.
    - [x] Updated tests `packages/remote/tests/overlay-contract.test.ts` and `packages/remote/tests/activation-render.test.ts`.
    - [x] Existing test `packages/remote/tests/relocation-equivalence.test.ts` with the new files listed.
    - [x] `make -f packages/remote/Makefile test-remote-manifests API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-joint-manifests`
    - [x] `make -f packages/remote/Makefile typecheck-remote lint-remote API_PORT=8768 UI_PORT=5168 MAILDEV_UI_PORT=1068 ENV=test-joint-manifests`
    - [x] Remote's six renders are byte-identical to Lot 0.
    - [x] UI tests: none touched. E2E tests: none touched.

- [ ] **Lot 2 — Final validation**
  - [x] Check the settings and the health answers on the final head of `feat/joint-host`.
  - [ ] Give the head to the lane that opens pull request B, whose CI runs the complete suites.
