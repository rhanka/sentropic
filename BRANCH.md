# Feature: No-Python guard over Python invocations (SJ-0s-2, row 14b)

## Objective
Extend `scripts/check-no-python.mjs` in four stacked SJ lots (`14b-1`..`14b-4`, each <= 150 non-test lines) to detect Python calls and Python container images across shell scripts, `Makefile`/`*.mk`, workflows, Dockerfiles, YAML manifests, `package.json` scripts, and symlinks outside `scripts/no-python-allowlist.json`.

## Scope / Guardrails
- Scope limited to `scripts/check-no-python.mjs`, `scripts/check-no-python.test.mjs`, `scripts/no-python-allowlist.json`, `.github/workflows/ci.yml` (`BR10-EX1`), and `BRANCH.md` (5 files <= 6; `Makefile` untouched).
- Make-only workflow, no direct Docker commands, `ENV=test-cluster-mesh` passed last, isolated worktree `tmp/sj-row14b` on `feat/sj-row14b-python-calls`, all text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `scripts/check-no-python.mjs`
  - `scripts/check-no-python.test.mjs`
  - `scripts/no-python-allowlist.json`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `acknowledge`: `BR10-EX1` (Row 14 / Row 14b CI wiring exception, `plan/10:271, 640`) — `.github/workflows/ci.yml` adds `scripts/check-no-python.mjs`, `scripts/check-no-python.test.mjs`, `scripts/no-python-allowlist.json` to `filters.global` (required so `consumer-contracts` resolves `global=true` for `scripts/*`) and updates the `check-no-python` step label. Impact: filter + label only; rollback: revert commits on `main`.
- `acknowledge`: Disk check at start on `/home/antoinefa/src/sentropic/tmp/sj-row14b` and `${TMPDIR:-/tmp}` = 96G free (class C floor 20 GiB met).
- `acknowledge`: `origin/main` CI `validate-publishable-manifests` fails on expired `BRLOCK-EX1` (`2026-11-30T00:00:00Z` in `.security/ci-lockfile-policy.json`, outside Row 14b scope).

## AI Flaky tests
- None (no AI tests in scope).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: Single scoped root-guard enhancement stacked in four <= 150-line SJ lots inside one worktree.

## UAT Management (in orchestration context)
- [x] No UI/browser UAT required (CI/CLI guard only).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `.h2a/reviews/pr1091-carbon.md`, and Row 14b (`SJ-0s-2`) in `plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md`.
  - [x] Confirm isolated worktree `tmp/sj-row14b` on branch `feat/sj-row14b-python-calls`, `Makefile` clean vs `origin/main`, and 96G free disk.
  - [x] Create `BRANCH.md` from `plan/BRANCH_TEMPLATE.md` and pass baseline `make scope-check ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh`.

- [x] **Lot 14b-1 (`SJ-0s-2a`) — Core predicates, bounded allowlist, CI global filter & shell/shebang guard (<= 150 non-test lines)**
  - [x] RED: add `t3a` tests for shell scripts, shebangs, wrappers, redirects, `uv`/`uvx`/`poetry`/`pipx`/`pypy3`/`py`, `copy`/`happy-service`, and bounded `allowedInvocations` (`count ?? 1`); run `make check-no-python ENV=test-cluster-mesh` (RED).
  - [x] Implement bounded `allowedInvocations`, predicates, `ci.yml` wiring (`BR10-EX1`), and `main()` (`t1`/`t2` stay green).
  - [x] Implement `scanShellSnippet`, `segmentInvokesPython`, and shebang/`*.sh` scanning; run `make scope-check ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh` (GREEN).

- [x] **Lot 14b-2 (`SJ-0s-2b`) — Heredoc/case/`# comment \` shell engine & Makefile/*.mk scanner (<= 150 non-test lines)**
  - [x] RED: add `t3b` tests for `case ... in` arms, `# harmless \`, shell heredocs (`bash <<'EOF'`, `cat <<EOF $(...)`, negative `cat <<'EOF'`), and `Makefile`/`*.mk` (`$(shell ...)`, `${shell ...}`); run `make check-no-python ENV=test-cluster-mesh` (RED).
  - [x] Implement `splitShellSegments`, `scanShellLines` (heredocs + `#` non-continuation), and `Makefile`/`*.mk` scanner; run `make scope-check ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh` (GREEN).

- [x] **Lot 14b-3 (`SJ-0s-2c`) — Dockerfiles & YAML workflows/compose/k8s scanners (<= 150 non-test lines)**
  - [x] RED: add `t3c` tests for `Dockerfile` (`FROM` registry/digest/`ARG`/`uv:python3.12`, `RUN <<EOF`, `ENTRYPOINT ["env","python3"]`) and YAML (`run:` inline/`|`/`>-`/multiline/`#`-in-quotes/heredocs, `uses:`, `shell:`, `image:`, `command:`, `entrypoint:`, `args:`); run `make check-no-python ENV=test-cluster-mesh` (RED).
  - [x] Implement `scanExecJson` and `Dockerfile` scanner (`t1`/`t2`/`t3a`/`t3b` stay green).
  - [x] Implement `.yml`/`.yaml` scanner (workflows + compose/k8s); run `make scope-check ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh` (GREEN).

- [x] **Lot 14b-4 (`SJ-0s-2d`) — package.json scripts & symlinks (<= 150 non-test lines)**
  - [x] RED: add `t3d` tests for `package.json` `scripts` (after `"name": "build"`) and symlinks; run `make check-no-python ENV=test-cluster-mesh` (RED).
  - [x] Implement `package.json` `scripts` and symlink target/name checks; run `make scope-check ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh` (GREEN).

- [ ] **Lot N — Final validation**
  - [ ] Run `make scope-check SCOPE_BASE=origin/main ENV=test-memory-mcp`, `make scope-check ENV=test-cluster-mesh && make check-no-python ENV=test-cluster-mesh`, and `make test-publishable-manifests SCOPE=scripts/ci/publishable-ci-wiring.test.mjs ENV=test-cluster-mesh`.
  - [ ] Update PR #1091 body with `BRANCH.md` text, per-lot line counts, and RED/GREEN evidence.
  - [ ] Commit removal of `BRANCH.md`, re-run `make check-no-python ENV=test-cluster-mesh`, push branch, and verify CI (do not merge).
