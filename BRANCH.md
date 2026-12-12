# Feature: Pages M1 atomic mechanical relocation + M2 cluster-mesh integration

## Objective
- Lot M1 (design r2 section 6): relocate active Pages code from sentropic-apps `apps/pages` at `176512a` into `@sentropic/pages` byte-identically, wire build/typecheck/test, port tests green. No functional change, no M6 build (seam only, descoped).
- Lot M2 (design r2 sections 3 and 6): register Pages as a cluster-mesh feature (`/pages` namespace contract, mesh plugin assembly, Pages feature module) without loading it when disabled; integrate the existing router behind an explicit Node stream bridge with backpressure and cancellation; keep identity, comments and MCP adapters working. No M6 build (emitter delivery after cutover; workspace shown via shell metadata only).
- Lot M1c (review lane, integrated by this merge): close the M1 relocation residuals — hermetic jose 6 auth gates, workspace topology gate, disposable database gate, relocation-equivalence proof and CI enforcement.

## Scope / Guardrails
- Scope limited to the paths below, including the exceptions documented in the Feedback Loop.
- Make-only workflow, no direct Docker commands; `ENV=<env>` always the last make argument; tests use `ENV=test-pages-*`, never `dev`.
- Pure-move commits may exceed 150 lines when the source is byte-identical and equivalence-verified (owner ruling 2026-12-10, design section 6.1); functional changes keep the 150-line limit.
- All new text in English. `BRANCH.md` is committed with the merge that integrates the M1c branch contract.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `probes/pages-m0/**`
  - `packages/pages/**`
  - `packages/contracts/**` (M2: `/pages` namespace registration only)
  - `packages/cluster-mesh/**` (M2: pages compose module, disabled union, exports, tests only)
  - `packages/artifacts/**` (M3: verified blob references, versioned S3 adapter, content handler streaming, tests only)
  - `packages/**` (BR01-EX1)
  - `Makefile` (BR01-EX1)
  - `docker-compose.pages-test.yml` (BR01-EX4 exception to the forbidden Compose glob)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml` (except `docker-compose.pages-test.yml`, BR01-EX4)
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `api/**`
  - `apps/**`
  - `sentropic-apps` (read-only source clone; never modified)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/ci.yml` (BR01-EX2)
  - `package-lock.json` (BR01-EX2, BR01-EX5)
  - `scripts/ci/tool-locks.json` (BR01-EX5)

## Feedback Loop
- [x] M0 probes and report only; no push.
- [x] BR01-EX1 (M1/M2/M3 lane) `Makefile` exception: add `build-pages`, `typecheck-pages`, `test-pages` targets for the new package, copying the established package target pattern (container scratch install from the package lock, pinned source image). Reason: M1 acceptance requires sentropic-native build/typecheck/test gates. Impact: additive targets only, no existing target changed. Rollback: revert the wiring commit; the relocation commit stays inert without targets.
- [x] BR01-EX2 (M1/M2/M3 lane) `package-lock.json` exception (conditional): update the root workspace lock only if adding the `packages/pages` workspace breaks `install-internal-packages`. Reason: npm ci lock/manifest consistency. Impact: mechanical lock entry for the new workspace. Rollback: revert the lock update with the wiring commit.
- [x] BR01-EX3 (M1/M2/M3 lane) pure-move exception: the relocation commit exceeds 150 lines by design (125 files). Condition: every moved file byte-identical to `176512a` (sha256 equivalence evidence), labelled as mechanical relocation, no functional change hidden inside.
- [x] M1 relocation, wiring and gates; no push.
- [x] BR01-EX4 (M1/M2/M3 lane, M1b) `packages/mcp-auth` + `packages/oauth-verify` exception: widen `jose` peer `^5.10.0` → `^5.10.0 || ^6.0.0` so `@sentropic/pages` keeps source `jose 6.2.18`. Reason: close M1 downgrade residual risk (preferred fix). Impact: peer metadata only. Rollback: revert peer commit + pages pin commit.
- [x] BR02-EX1 (M2) `packages/contracts/**` + `packages/cluster-mesh/**` exception: register the `/pages` namespace, add the host-injected pages compose module, extend the disabled-module union and the `./compose/pages` export. Reason: design section 3.1 feature registration through the existing namespace registry and `createClusterMeshPlugin`. Impact: additive namespace key and compose module; no existing namespace changes. Rollback: revert the namespace and compose commits; Pages keeps its standalone server.
- [x] BR02-EX2 (M2) `package-lock.json` exception (conditional, root lock): align the `@sentropic/pages` workspace entry only if the new `hono` / `@hono/node-server` / `@sentropic/cluster-mesh` dependencies require it. Reason: npm ci lock/manifest consistency. Impact: mechanical lock entry. Rollback: revert with the pages dependency commit.
- [x] M2 registry, feature module, dedicated assembly, stream bridge and gates; no push.
- [x] BR03-EX1 (M3) `packages/artifacts/**` exception: add verified blob references (storage key, S3 VersionId, SHA-256, byte length), a versioned S3 adapter and single-pass content-handler serving. Reason: design section 4.1/4.3 requires publication-time verification and version-pinned single-pass serving, and the M3 file list names the artifacts S3 adapters, content contracts and handlers. Impact: additive modules and an optional `versions` dependency on the content handler; existing byte-array APIs and every existing call site stay unchanged. Rollback: revert the M3 artifacts commits; the published handler keeps serving through the legacy byte path.
- [x] M3 verified references, historical verification tooling, single-pass serving and gates; no push.
- [x] **BR01-EX1 (M1c lane, forbidden `Makefile` + `packages/**`)** `acknowledge` — **GRANTED** by the M1c review lane brief ("Makefile and compose edits only within the BRANCH.md exceptions already declared (BR01-EX1 and any other listed)"). Reason: the Pages payload is `packages/pages/**` and its gates are root Make targets. Impact: `build/typecheck/lint/test-pages`, `test-pages-workspace`, `test-pages-db`, plus the hermetic jose matrix inside the oauth-verify/mcp-auth gates. Rollback: revert the commit series; no shipped runtime path reads these targets.
- [x] **BR01-EX2 (M1c lane, `.github/workflows/ci.yml`) — ratified by the owner on 2026-12-11.** Rationale: review fix 6 requires CI to enforce the Pages checks, including DB integration and cleanup. Impact: the `pages` change filter selects `validate-pages`, which runs static checks, the workspace gate and the DB suites. The `ci-gate` job depends on and evaluates `validate-pages`. Rollback: remove the Pages filter and output, the validation job and its `ci-gate` wiring together.
- [x] **BR01-EX3 (M1c lane, `scripts/ci/**` classification) — withdrawn.** Rationale: the jose installation assertion lives at `packages/mcp-auth/scripts/resolved-installation.mjs` under EX1. Impact: no broad scope grant for `scripts/ci/**`. EX5 covers the single catalog file. Rollback: no classification change to revert. Restoring the removed helper at `scripts/ci/resolved-tool-version.mjs` would require a new exception.
- [x] **BR01-EX4 (M1c lane, `docker-compose.pages-test.yml`) — ratified by the owner on 2026-12-11.** Rationale: use a standalone topology so the DB gate can verify its full cleanup target without loading the shared stack. Preserve the test-only durability settings introduced in `a580fc632b` to avoid checkpoint stalls in the comments suites. Impact: one internal Postgres service with a project-owned data volume and network under `<test-env>-pages-db`. Rollback: revert the Compose file and its Pages Make and guard wiring together. Disable the two DB gate entry points if the standalone topology must be removed before a verified replacement is available.
- [x] **BR01-EX5 (M1c lane, `package-lock.json`, `scripts/ci/tool-locks.json`) — ratified by the owner on 2026-12-11.** Rationale: the root lock models hoisted jose 5 and Pages-local jose 6 (`e8af0689c1`, `15c2cc5dd2`). The locked-tools catalog supplies the jose 6.2.18 auth test matrix profile (`f329458673`). Impact: the root install resolves the topology exercised by the workspace gate, and auth tooling can install the pinned jose 6 profile. Rollback: restore the previous jose constraints and regenerate the root lock and affected tool profile through the lock-authoring targets. Verify that the root dependency graph and auth gates agree with the restored pins.
- [x] Owner ratifies EX2, EX4 and EX5 and commits the branch contract. EX3 grants no paths.
- [x] Both lanes numbered `BR01-EXn` independently; the M1/M2/M3 items keep their original ids with an explicit lane tag and the M1c items keep theirs, so no exception text or id is lost by the merge.
- [x] M1c integrated into this branch: `Makefile`, both lockfiles and this file merged as a union; no push.
- [x] BR01-EX3 stays true of the relocation commit; 14 relocated files later changed under approved M3 commits, so the M1c equivalence baseline is re-authored to the merged tree (14 digests updated, 18 post-relocation additions named). No new exception; no push.
