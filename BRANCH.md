# chore(cluster-mesh): pin the Engram peer to 0.33.0

## Objective
- [x] Move `@sentropic/cluster-mesh` from `@sentropic/engram` 0.29.2 to the published 0.33.0 (exact development pin, peer `>=0.33.0 <0.34.0`) and release it as 0.31.5.

## Scope / Guardrails
- [x] Keep every recorded install universe, lock, fixture and qualification artifact coherent with 0.33.0, through make targets only.
- [x] No Engram edit; no cluster-mesh runtime change; synthetic data only.
- [x] Leave the stale root override `@sentropic/engram@0.29.1` untouched (it matches no installed node).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `Makefile`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/mcp-memory.spec.ts`
  - `packages/cluster-mesh/tests/engram-memory/intent-carriage.spec.ts`
  - `packages/cluster-mesh/tests/engram-memory/dreaming-local.spec.ts`
  - `packages/cluster-mesh/tests/engram-memory/closing-host.ts`
  - `packages/cluster-mesh/tests/engram-memory/qualification.mk`
  - `packages/cluster-mesh/tests/storage/cold-workspace.sh`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `tools/memory-mcp-l5/artifacts/**`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**` — used by `BR24-EX2`
  - `scripts/ci/**` — used by `BR24-EX1`
  - `package-lock.json`, `api/package-lock.json` — used by `BR24-EX3`
- **Exception process**:
  - [x] Record reason, impact and rollback before exceptions.

## Feedback Loop
- [x] BR24-EX1 — `scripts/ci` recorded install universe follows the 0.33.0 peer. Reason: the four shallow cluster-mesh tool profiles in `scripts/ci/tool-locks.json` key on `@sentropic/engram@0.29.2`, and the wiring and lockfile tests assert the 0.29.2 tuple and root record. Impact: CI tool catalog (renewed by `make lock-ci-tools`) and test assertions only. Rollback: revert the commits carrying this exception.
- [x] BR24-EX2 — `.github/workflows/ci.yml` post-publication PEERS tuple requests `@sentropic/engram@0.33.0`, which the new peer floor requires. Impact: release-train qualification tuple only, mirrored in `scripts/ci/publishable-ci-wiring.test.mjs`. Rollback: revert the commit carrying this exception.
- [x] BR24-EX3 — root and api locks re-authored by `make lock-root` and `make lock-api`. Engram 0.33.0 nests under `packages/cluster-mesh/node_modules` because `packages/remote` installs the published cluster-mesh 0.30.18 with the 0.29 peer. Impact: recorded locks only. Rollback: revert the lock commits.
- [ ] `attention`: the P1 pre-candidate manifest needs `make memory-l5-pack` after the lock commit (it binds HEAD and the committed lock), then the new digest goes into `qualification.mk`.

## AI Flaky tests
- [x] Not applicable (no AI test in scope).

## Orchestration Mode (AI-selected)
- [x] Mono-branch + cherry-pick. Single dependency move, one test cycle with `ENV=lot24-engram-033`.

## UAT Management (in orchestration context)
- [x] Package only. No UI change.

## Plan / Todo (lot-based)
- [x] Pin the peer and development dependency, catalog range, cold-workspace tools, PEERS tuples and pin assertions to 0.33.0.
- [x] Bump cluster-mesh to 0.31.5 with host entry, changelog and selected fixture alignment.
- [x] Rename and renew the four engram tool profiles with `make lock-ci-tools LOCK_PROFILES="@sentropic/engram@0.33.0"`.
- [x] Re-author the root and api locks with `make lock-root` and `make lock-api`.
- [x] Run `make test-ci-lockfile-installs`, `make test-publishable-manifests SCOPE=scripts/ci/publishable-ci-wiring.test.mjs`.
- [x] Run `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make test-cluster-mesh` with `ENV=lot24-engram-033`.
- [ ] Regenerate the P1 pre-candidate manifest with `make memory-l5-pack STAGE=pre-candidate` after the lock commit and update `qualification.mk`.
