# feat(cluster-mesh): verify canonical linked graph bytes

## Objective
- [x] Bind graph blocks and manifests to the exact safe UTF-8 bytes for GRAPH-EMBED M18.

## Scope / Guardrails
- [x] Use synthetic records and structural Engram pins only. Keep codecs and the reader for subsequent lots.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `deploy/ci/pages-prod/operator.mjs`
  - `scripts/ci/pages-prod.test.mjs`
  - `Makefile`
  - `packages/cluster-mesh/src/graph/**`
  - `packages/cluster-mesh/src/compile/contract/**`
  - `packages/cluster-mesh/src/shared/canonical.ts`
  - `packages/cluster-mesh/tests/graph/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.

## Pages rollout exception for PR 1263
- [x] BR1263-EX1 — Allow Makefile to expose a sequenced rollout, offline recovery and local tests. Existing deploy cannot hold IdP through API migrations. Impact is limited to explicit new targets and their validation. Revert the targets and helpers to withdraw the procedure and keep production on hold.

## fix(prod): adapt Pages operator to live export lock and absent artifact-content
- [x] Keep the exporter precheck and leave image updates to the platform admin.
- [x] Allow an absent artifact-content deployment during rollback and resume. Still block on replicas, lingering pods or other kubectl errors.
- [x] Run `make test-pages-prod API_PORT=9995 UI_PORT=6195 MAILDEV_UI_PORT=1995 ENV=test-prod-fix` without cluster access.
- [x] BR1266-EX1 — Run test-pages-prod at nice 19 in local and CI runs. The Makefile change selects full integration for the mixed operator and test change required by consumer-contracts. Remove the nice prefix to revert.

## fix(prod): accept the live pg/ backup prefix in the Pages operator
- [x] BR1267-EX1 — Set `KUBECONFIG=/dev/null` for the offline Pages tests so they never inherit a live kubeconfig. The Makefile change selects full CI for the operator and test pair required by consumer-contracts. Remove the assignment to revert.
- [x] Accept only `app/` and `pg/` with the existing timestamp and suffix. Keep all other backup checks intact.
- [x] Cover both prefixes, reject unknown, traversal and missing prefixes, and verify the exact upload key in `scripts/ci/pages-prod.test.mjs`.
- [x] Run `make test-pages-prod API_PORT=9996 UI_PORT=6196 MAILDEV_UI_PORT=1996 ENV=test-prod-fix2` without cluster access.

## fix(prod): accept the runtime config digest as the running Pages image
- [x] Accept the pinned config digest and the old image reference for ready containers. Preserve the independent image ID check.
- [x] Cover both accepted values, unrelated digests and references, readiness, and the image ID in `scripts/ci/pages-prod.test.mjs`.
- [x] Run `make test-pages-prod API_PORT=9997 UI_PORT=6197 MAILDEV_UI_PORT=1997 ENV=test-prod-fix3` without cluster access.
- [x] Route the offline Pages test through full CI as required by the consumer-contract gate (BR1273-EX1).

## Feedback Loop
- [x] BR1273-EX1. Allow `.github/workflows/ci.yml` to select full integration for the mixed operator and test diff. Revert the exact Pages test path entry to restore prior dispatch.
- [x] Stack 0.31.4 on #1256 (61119d4e6). Both PRs target main to run CI. Merge #1256 first. Leave merging to the conductor.

## AI Flaky tests
- [x] Offline vectors only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Run M2 then M18 serially on 9192/5392/1192 with ENV=test-graph-m2.

## UAT Management (in orchestration context)
- [x] Package only. No interactive UI changes.

## Plan / Todo (lot-based)
- [x] Exercise Node SHA-256, byte limits and canonical refusals in tests/graph/bytes.spec.ts.
- [x] Share the canonical encoder and digest with compile and rerun tests/compile and tests/graph.
- [x] Compare the same vectors in sandboxed Chromium via tests/graph/opaque.mk and opaque.mjs.
- [x] Align the host version and packaging fixtures for 0.31.4. Run package tests, type checks, lint and build.
- [x] Confirm Chromium 153.0.8010.12 reported null origin and about:srcdoc without Web Crypto. Both byte vectors and all 17 refusals matched Node.
- [x] Reproduce with `nice -n 19 make -f Makefile -f packages/cluster-mesh/tests/graph/opaque.mk test-graph-opaque API_PORT=9192 UI_PORT=5392 MAILDEV_UI_PORT=1192 ENV=test-graph-m2`.
