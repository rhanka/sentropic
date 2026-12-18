# feat(cluster-mesh): define the linked graph v1 wire contract

## Objective
- [x] Freeze the descriptor, block columns and safe byte vectors for GRAPH-EMBED M2.

## Scope / Guardrails
- [x] Use synthetic records and structural Engram pins only. Keep codecs and the reader for subsequent lots.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `deploy/ci/pages-prod/operator.mjs`
  - `scripts/ci/pages-prod.test.mjs`
  - `Makefile`
  - `packages/cluster-mesh/src/graph/**`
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

## Feedback Loop
- [x] Align the wire contract release and packaging fixtures at 0.31.3 after main reached 0.31.2. Leave merging to the conductor.

## AI Flaky tests
- [x] Offline vectors only.

## Orchestration Mode (AI-selected)
- [x] Multi-branch. Run M2 then M18 serially on 9192/5392/1192 with ENV=test-graph-m2.

## UAT Management (in orchestration context)
- [x] Package only. No interactive UI changes.

## Plan / Todo (lot-based)
- [x] Match the frozen linked pins at rhanka/engram@23da26f7c and the fr-literal-v1 profile.
- [x] Test tests/graph/wire.spec.ts with canonical bytes, feature negotiation and malformed descriptors.
- [x] Export ./graph/contract, align package and fixture versions, run package tests, lint and type checks.
