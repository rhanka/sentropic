# feat(cluster-mesh): verify canonical linked graph bytes

## Objective
- [x] Bind graph blocks and manifests to the exact safe UTF-8 bytes for GRAPH-EMBED M18.

## Scope / Guardrails
- [x] Use synthetic records and structural Engram pins only. Keep codecs and the reader for subsequent lots.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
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
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.

## Pages rollout exception for PR 1263
- [x] BR1263-EX1 — Allow Makefile to expose a sequenced rollout, offline recovery and local tests. Existing deploy cannot hold IdP through API migrations. Impact is limited to explicit new targets and their validation. Revert the targets and helpers to withdraw the procedure and keep production on hold.

## Feedback Loop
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
