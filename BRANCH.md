# Feature: Remote control mutualized with Pages — RC0 baseline and RC1 atomic import

## Objective
Pin the `sentropic-apps` remote-control source (RC0) and relocate its server, broker, catalogue, terminal UI and audit code byte-identically into `@sentropic/remote` (RC1), behind an executable equivalence guard, with build, typecheck and tests wired through package-local make targets and no functional change.

## Scope / Guardrails
- Scope limited to lots RC0 (read-only baseline on `sentropic-apps`) and RC1 (atomic import) of the remote-control lane; RC2 (feature registration and mesh bridge), RC3 (live UI #57 reland) and RC4 (migrations, audit roles, config) are out of scope.
- `sentropic-apps` is read-only: nothing is written, committed or pushed there.
- One migration max in `api/drizzle/*.sql` — not used by this branch.
- Make-only workflow, no direct Docker commands in the committed wiring; `ENV=<env>` is the last argument of every make command.
- Test environments only (`ENV=test-rc-mesh`); `ENV=dev` is never used.
- Branch development happens in the isolated worktree `tmp/rc-mesh` on `feat/remote-control-mesh`.
- No push from this branch; the conductor owns integration.
- Atomic commits (~150 changed lines) except verified, unchanged source moves (owner ratification: a large commit is allowed only for a verified, unchanged relocation).
- All new text in English; no secret values anywhere.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `packages/pages/**`
  - `sentropic-apps` (external frozen repository: read-only source, never written)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package.json` (root workspaces entry — not expected: the existing `packages/*` glob already covers `packages/remote`)
  - `package-lock.json` (root workspace lock entry, regenerated through `make lock-root`, never hand-edited without a recorded deviation)
  - `api/drizzle/*.sql` — not used
  - `.github/workflows/**` — not used
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- `BR1-EX1` — root `package-lock.json` (workspace lock entry for `@sentropic/remote`).
  - Reason: root `workspaces` glob `packages/*` makes `packages/remote` a workspace member the moment the directory exists; `npm ci` at the root fails closed with `Missing: @sentropic/remote@0.0.0 from lock file` (reproduced on a minimal fixture), which would break `make install-internal-packages`, `make prepare-node-workspace` and every api/ui gate.
  - Impact: one lock entry for a `private` package plus any nested resolutions its pins require; no source file, no publication, no version bump (the package is `private` until cutover).
  - Rollback: `git checkout -- package-lock.json` and delete `packages/remote`; no consumer depends on the entry.
- `attention`: the root `Makefile` is forbidden in this branch and exposes no generic per-package build/typecheck/test target, so the RC1 gates are package-local (`make -f packages/remote/Makefile <target> ENV=test-rc-mesh`), mirroring the `packages/cluster-mesh/packaging.mk` and `packages/live-speech/verify.mk` precedents. No root `Makefile` target was added.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one builder, one isolated package, serial lot dependency (RC0 then RC1); the conductor integrates the lane.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- This lane has no user-facing surface (no UI, no deployment): UAT starts at RC2/RC3.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, the framing `CADRAGE-r2.md` (§2, §3) and `OWNER-DECISIONS.md`.
  - [x] Read the Pages M1 precedent (`packages/pages/equivalence.json`, `packages/pages/tests/relocation-equivalence.test.ts`, M1 `REPORT.md`).
  - [x] Confirm the isolated worktree `tmp/rc-mesh` and branch `feat/remote-control-mesh`; no prior-lane leftovers (no bundles, patches or `tmp/*-git` copies).
  - [x] Capture the Makefile targets available for the gates.
  - [x] Define the environment mapping: gates on `ENV=test-rc-mesh` only.
  - [x] Confirm command style: `make ... ENV=test-rc-mesh` with `ENV` last.
  - [x] Validate scope boundaries (`Allowed`/`Forbidden`/`Conditional`) and declare `BR1-EX1`.

- [x] **Lot RC0 — Baseline (read-only on `sentropic-apps`)**
  - [x] Pin the `sentropic-apps` `origin/main` SHA (`b0a2fcc534a182ca622a661878f7ec73e8800fbb`, read via `git ls-remote`, no fetch).
  - [x] List the remote-control server modules under `apps/remote` (126 files: 37 `src`, 34 tests + fixtures, 16 `deploy`, 5 root files).
  - [x] Record the v1 import graph from `src/main.ts` and the module reachability.
  - [x] Capture the closed live-UI PR #57 diff (`gh pr diff 57 --repo rhanka/sentropic-apps`, 7 893 lines, 31 files) into `.tmp/remote-cadrage/pr57.diff`.
  - [x] Record the source green test count and typecheck result (`316 tests: 277 pass, 0 fail, 39 skipped`; `tsc --noEmit` exit 0).
  - [x] Write `.tmp/remote-cadrage/RC0.md`.

- [x] **Lot RC1 — Atomic import into `packages/remote`**
  - [x] Copy the v1-reachable server code, terminal UI, audit sinks and their tests byte-identically from the pinned SHA.
  - [x] Author `packages/remote/equivalence.json` (sha256 per relocated file against the pinned SHA).
  - [x] Author `packages/remote/tests/relocation-equivalence.test.ts` (executable drift guard).
  - [x] Wire `packages/remote/package.json` (`@sentropic/remote`, `private`) and the standalone lock.
  - [x] Wire build, typecheck and tests through package-local make targets; no root `Makefile` change.
  - [x] Record the root workspace lock entry (`BR1-EX1`).
  - [x] Lot gate:
    - [x] **Package gates**
      - [x] `make -f packages/remote/Makefile build-remote ENV=test-rc-mesh`
      - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-rc-mesh`
      - [x] `make -f packages/remote/Makefile test-remote ENV=test-rc-mesh`
      - [x] `make check-no-python ENV=test-rc-mesh`
    - [x] Scope gate: `make scope-check ENV=test-rc-mesh`
