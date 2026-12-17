# Fix: memory citation ingest mandate scope and enrollment

## Objective
Close Ember's C1 review finding 1 (High): the legacy HTTP citation ingest must
refuse a mandate whose scope is another workspace, and must refuse to record
anything for a workspace that has not opted in to memory.

## Scope / Guardrails
- Scope limited to the `/memory` citation ingest seam of `@sentropic/cluster-mesh`.
- Make-only workflow, no direct Docker commands, no `npx`, no Python.
- Branch development happens in this clone on `fix/memory-ingest-mandate-scope`
  (PR #1226 was still open, so the branch starts at `feat/memory-c1-close`).
- Automated test campaigns run on `ENV=test-mem-ingest`, never on `ENV=dev`.
- In every `make` command, `ENV=<env>` is the last argument, with all three
  ports (`API_PORT`, `UI_PORT`, `MAILDEV_UI_PORT`) passed.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/src/memory/access-port.ts`
  - `packages/cluster-mesh/src/memory/service.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/compose/memory.ts`
  - `packages/cluster-mesh/tests/engram-memory/closing.spec.ts`
  - `packages/cluster-mesh/tests/memory/r12-access-and-degraded.spec.ts`
  - `packages/cluster-mesh/tests/packaging/types-and-bundlers.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/package.json`
  - `package-lock.json`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `packages/cluster-mesh/src/engram-memory/enrollment.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql` (max 1 file)
- **Exception process**:
  - Declare exception ID `BRC1IX-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `attention`: PR #1226 (`feat/memory-c1-close`) was still open at branch time;
  this branch is stacked on it and adds only the ingest-scope fix.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one finding, one lot, one package surface.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm the branch base: PR #1226 open, so branch from `feat/memory-c1-close`.
  - [x] Read the flagged code: `verifyAuthority`, the citation route, the adapter and journal paths.
  - [x] Confirm command style: `make ... API_PORT=9181 UI_PORT=5381 MAILDEV_UI_PORT=1181 ENV=test-mem-ingest`.
  - [x] Validate scope boundaries (`Allowed`/`Forbidden`/`Conditional`).

- [x] **Lot 1 — Scope and enrollment on the citation ingest**
  - [x] Red first: a FOREIGN-mandate HTTP citation ingest test, plus an un-enrolled refusal test.
  - [x] Compare `mandate.scope` against the port workspace in `verifyAuthority`.
  - [x] Gate the citation ingest on the durable workspace enrollment.
  - [x] Align the existing mandate fixtures and the packaging snippet with the contract.
  - [x] Lot gate:
    - [x] `make test-cluster-mesh SCOPE=tests/engram-memory/closing.spec.ts API_PORT=9181 UI_PORT=5381 MAILDEV_UI_PORT=1181 ENV=test-mem-ingest`
    - [x] `make test-cluster-mesh SCOPE=tests/memory/r12-access-and-degraded.spec.ts API_PORT=9181 UI_PORT=5381 MAILDEV_UI_PORT=1181 ENV=test-mem-ingest`
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/prepare-artifacts.spec.ts API_PORT=9181 UI_PORT=5381 MAILDEV_UI_PORT=1181 ENV=test-mem-ingest`
    - [x] `make typecheck-cluster-mesh API_PORT=9181 UI_PORT=5381 MAILDEV_UI_PORT=1181 ENV=test-mem-ingest`
    - [x] `make lint-cluster-mesh API_PORT=9181 UI_PORT=5381 MAILDEV_UI_PORT=1181 ENV=test-mem-ingest`

- [x] **Lot 2 — Publication**
  - [x] Bump `packages/cluster-mesh/package.json` (patch) for the `src/**` change.
  - [x] Push the branch and open the PR against `main` (`#1235`).

- [x] Merge the updated #1226 head dc2cd9f84, retaining the scoped ingest and 0.30.26 lock entry.
