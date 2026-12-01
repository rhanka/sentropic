# Fix: SCA cross-spawn GHSA-ghv9-86vm-4v8m

## Objective
Bump every resolved cross-spawn to a patched version (6.x to 6.0.7 or later, 7.x to 7.1.0 or later) in all lockfiles the SCA gates scan, unblocking all PRs and the next main run.

## Scope / Guardrails
- Scope limited to lockfile version bumps for GHSA-ghv9-86vm-4v8m (cross-spawn command injection, Windows batch files).
- Advisory range: vulnerable below 6.0.7 and from 7.0.0 below 7.1.0; patched 6.0.7 and 7.1.0 (published 2026-11-29, verified on npm registry).
- Make-only workflow, Docker-first, no direct host installs.
- Branch development happens in isolated worktree `tmp/sca-cross-spawn`.
- All verification runs on dedicated environment (`ENV=test-sca-cross-spawn`), never on root `dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- No `make clean-all`. Selective `git add` only, add and commit in separate calls, no AI attribution trailers.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `package-lock.json` (root workspaces lock: root, api, ui, packages)
  - `api/package-lock.json` (standalone api lock)
  - `ui/package-lock.json` (standalone ui lock)
  - `e2e/package-lock.json` (verify-only, no cross-spawn references)
  - `apps/auth-idp/web/package-lock.json` (verify-only, no cross-spawn references)
  - `scripts/ci/tool-locks.json` (ci-catalog tool profiles)
  - `scripts/ci/consumer-locks.json` (ci-catalog consumer profiles)
  - `BRANCH.md` (this file, checkboxes updated with each commit)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package.json` (root, api, ui: only for an `overrides` entry if no parent update exists)
  - `.security/vulnerability-register.yaml` (only to record an override exception per harness-security)
  - `.github/workflows/**`
  - `api/drizzle/*.sql` (max 1 file, not expected)
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.
  - No exceptions declared: no Makefile or workflow edit is planned. Targeted transitive refresh reuses the `lock-root` container pattern (`node:24-alpine`, `--package-lock-only`) because no make target exists for a single-package lock refresh; a full `make lock-root` refresh is rejected as non-minimal.

## Feedback Loop
- No exceptions declared.
- Min-release-age policy check: `.security/ci-lockfile-policy.json` exists and contains only the `shared-node-tag` image-digest exemption (owner CI maintainers, review_by 2026-12-30); no min-age, quarantine, or release-freshness rule exists anywhere in the repo. The STOP condition does not trigger. Patched versions verified on the registry (6.0.7 and 7.1.0 published 2026-11-29).
- Tool-locks process: `scripts/ci/tool-locks.json` + `scripts/ci/consumer-locks.json` renewed via `scripts/ci/lock-authoring.mjs renew-catalog --profile` (sanctioned entrypoint `make lock-ci-tools LOCK_PROFILES=...`; guarded by `scripts/ci/ci-lockfile-installs.mjs` + test). Covered non-catalog locks with no cross-spawn: `e2e`, `apps/auth-idp/web`, `apps/sandbox-node/k8s/build-tools`, `e2e/npm-toolchain`, `packages/llm-mesh/seat-tools`, `spec/ci-cd-ten-minutes/dossier`, `tools/scw-tem-mock`.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single dependency fix, one test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one orthogonal lockfile bump, no behavior change, single branch suffices.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI changes in this branch: no UAT required. Verification is gate-based (audit gates, typecheck, CI green).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Create isolated worktree `tmp/sca-cross-spawn` from `origin/main` on branch `fix/sca-cross-spawn-ghsa-ghv9` and verify branch.
  - [x] Baseline `npm audit` on root workspaces tree: exactly one HIGH/CRITICAL, cross-spawn GHSA-ghv9-86vm-4v8m.
  - [x] Verify patched versions exist on npm registry: 6.0.7 and 7.1.0 (also 7.1.1, 7.1.2 published).
  - [x] Map cross-spawn parents: root (sdk ^7.0.5, eslint ^7.0.6, execa ^6.0.0 nested 6.0.6, foreground-child ^7.0.6), api (sdk, eslint, foreground-child), ui (eslint). All ranges admit patched versions, so a lock refresh suffices and no `overrides` entry is expected.
  - [x] Confirm no min-release-age gate exists in the repo.
  - [x] Confirm scope boundaries, no exceptions needed.
- [x] **Lot 1 — Bump cross-spawn in scanned lockfiles**
  - [x] Refresh root `package-lock.json`: nested `execa` copy 6.0.6 to 6.0.10 via targeted `npm update cross-spawn --package-lock-only` in `node:24-alpine` (same pattern as `lock-root`); top-level 7.0.6 to 7.1.0 via surgical lock entry update (npm refuses hoisted transitive moves; 7.1.0 manifest deps and engines verified identical to 7.0.6, integrity from registry `dist.integrity`).
  - [x] Refresh `api/package-lock.json` and `ui/package-lock.json` to 7.1.0 the same way.
  - [x] Verify `e2e` and `apps/auth-idp/web` locks still contain no cross-spawn.
  - [x] Confirm resolved versions: 7.0.6 to 7.1.0, nested 6.0.6 to 6.0.10. No `overrides`, no register change.
  - [x] Renew ci-catalog profiles via `scripts/ci/lock-authoring.mjs --write-locks renew-catalog --profile` (parent lock refresh, no overrides; the sanctioned entrypoint is `make lock-ci-tools LOCK_PROFILES=...`, the same container pattern was invoked directly for the first pass).
  - [x] Scope the renewal to cross-spawn only: the full re-resolve also floated unrelated versions (notably `@sentropic/mcp-platform` 0.4.0 to 0.4.3 in the cluster-mesh consumer profiles), which removed 0.4.0 from the frozen-registry universe and broke `validate-cluster-mesh (install, memory-mcp)` — `@sentropic/engram@0.28.0` pins exact optional peer `0.4.0` (CI ETARGET, two consecutive runs). Restored every non-cross-spawn record byte-identical from the previous commit; the six profiles now differ only in cross-spawn (7.0.6 to 7.1.2, 6.0.6 to 6.0.10). No authoring entrypoint supports version-scoped profile edits; every applied record is verbatim npm-resolved output, no new graph was resolved by hand.
  - [x] Full local `make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-ci-sca-gate` passes: 10 lockfiles + 75 catalog profiles, 0 unregistered, 0 errors (unit tests 17/17).
  - [x] `make test-ci-lockfile-installs ENV=test-sca-cross-spawn` passes 29/29 (frozen-registry, locked-consumer, install-bindings).
  - [x] Frozen-universe peer repro passes: installing the registry `@sentropic/engram@0.28.0` tarball through the worktree universe (`locked-consumer.mjs`) exits 0 and resolves cross-spawn 7.1.2.
  - [ ] Lot gate:
    - [x] `node .security/audit-gate.mjs --omit=dev --workspaces --include-workspace-root` passes in Docker (api base/production gate equivalent).
    - [x] `node .security/audit-gate.mjs --omit=dev --workspace sentropic-ui` passes in Docker (ui base gate equivalent).
    - [x] Raw `npm audit --audit-level=high --omit=dev` clean for the `apps/auth-idp/web` stage gate (unaffected, verify-only).
    - [ ] `make test-api-security-sca ENV=test-sca-cross-spawn` passes (last argument).
    - [ ] `make test-ui-security-sca ENV=test-sca-cross-spawn` passes (last argument).
- [ ] **Lot 2 — Regression gates**
  - [x] `make typecheck-api ENV=test-sca-cross-spawn` passes (covers the local typecheck-api Docker build path).
  - [x] `make build-api-image ENV=test-sca-cross-spawn` passes (exercises both api Dockerfile audit gates).
  - [x] `make build-ui ENV=test-sca-cross-spawn` passes (exercises the ui Dockerfile audit gate).
- [ ] **Lot N — Final validation**
  - [ ] Typecheck and lint for impacted components.
  - [ ] No `packages/*/src/**` changed: no package version bump required (`enforce-package-bump` not triggered).
  - [ ] Final gate step 1: create PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run and verify branch CI on that PR and resolve remaining blockers (stay on task until CI is green).
  - [ ] Final gate step 3: once CI is green, commit removal of `BRANCH.md`, push, report. Do not merge.
