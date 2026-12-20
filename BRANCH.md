# Feature: Cluster-Mesh Headless Lane Pilot (PR-1)

## Objective
Add `@sentropic/cluster-mesh/workstation/lane-pilot` and the `cluster-mesh-lane` CLI (`run`, `status`, `doctor`) as the headless mode of the workstation process pilot, implementing Carbon v2 (A.1-A.12) and all binding Opus 5.5 v2 corrections (B1-B5, M2-M4, N1-N3) so swarm and conductors get safe `agy` (Gemini Helium) and `vibe` (Mistral 5 Flash) lanes.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/**` and `BRANCH.md`.
- One migration max in `api/drizzle/*.sql` (none required).
- Make-only workflow, no direct Docker commands, `DOCKER_CONTEXT=kiri`.
- Branch work in isolated clone `/home/antoinefa/src/sentropic/tmp/clones/lane-pilot` on `feat/cluster-mesh-lane-pilot`, stacked on `feat/cluster-mesh-workstation-core` (PR #1296, `0.33.0`).
- Automated test runs bounded (`--maxWorkers=1`, `NODE_OPTIONS=--max-old-space-size=2048`, `nice -n 19`, `ENV=test-lane-pilot`, `API_PORT=9701 UI_PORT=6001 MAILDEV_UI_PORT=1701`).
- In every `make` command, `ENV=test-lane-pilot` must be passed as the last argument.
- Never rewrite history, force-push, add AI attribution trailers, run `make clean-all` / `ENV=dev`, or invoke `systemd-run`/`sudo`/`pkexec` from agent shell.
- All new text in English; zero Python.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/scripts/install-lane-pilot.sh`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/workstation/lane-pilot/**`
  - `packages/cluster-mesh/src/workstation/process-pilot/index.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/tests/workstation/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
  - `package-lock.json`
- **Exception process**:
  - Declare exception ID `BRLP-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `BRLP-M1-DEFERRED` — `acknowledge`: Owner decision (20/12): « On ne bloque que si on a une capacité proxy via h2a/cluster mesh sinon on reporte ». Verified zero egress/SNI/CONNECT proxy relay exists in either repo: `sentropic` (`packages/cluster-mesh/src/` and `api/src/`) contains only RPC credit evaluators (`sessions/relay-*`, `trunk/credit.ts`) and declarative `egressPolicyRef` strings (`speech/config.ts`, `speech/projection.ts`); `h2a` (`origin/main:packages/`) contains only the `--unshare-net` loopback probe (`packages/h2a-runtime/src/muse-outer.ts:78`). Therefore M1 (TCP loopback isolation / `--unshare-net` + exact-host SNI relay) is **deferred to PR-3 per owner 20/12**. Known residual in PR-1: shared host network namespace (so TCP `127.0.0.1` ports such as CDP 9222/9333 and abstract Unix sockets such as `@/tmp/.X11-unix/X0` remain reachable inside the lane until PR-3).
- `BRLP-EX1` — `package-lock.json`: Sync `packages/cluster-mesh` version entry from `0.33.0` to `0.36.0` (required by CI train lock-sync check in `.github/workflows/ci.yml`). Impact: single version string line in root lockfile. Rollback: revert the line.
- `BRLP-VERSION` — `acknowledge`: Allocated version is `0.36.0` (conductor allocation on 20/12 after `#1296` merged and `0.33.0` published; skips `0.33.1` `#1292`, `0.34.0` `#1293`, and `0.35.0` `#1282`). Catalog `comments` range widened to `>=0.21.0 <0.37.0` with `registry.spec.ts`, `host-entry.ts`, `fixtures/selected`, and root `package-lock.json` aligned.
- `BRLP-N2-RUNTIME` — `acknowledge`: Host `/usr/bin/node` is `v22.22.1`, while `@sentropic/cluster-mesh` requires `>=24.15.0 <25.0.0 || >=25.9.0`. Host nvm provides `/home/antoinefa/.nvm/versions/node/v24.18.0/bin/node`. PR-1 enforces the Node floor in `runtime-pin.ts` and ships `scripts/install-lane-pilot.sh` to install a pinned launcher referencing Node >= 24.15.0.
- `BRLP-M2-DOCKER` — `acknowledge`: Docker sockets are hidden by default via `--tmpfs /run` and `DOCKER_CONTEXT`/`DOCKER_HOST` stripped. Opt-in `allowDocker: true` requires the canonical repo root to appear in owner-configured `dockerApprovedRepos` in `workstation.json` (`0600`) and is recorded in `result.json` and `.lane.json` until the PR-3 Docker broker lands.
- `BRLP-VIBE-FLAGS` — `acknowledge`: Per Opus v2 MINOR, `vibe` 3.2.7 is a Python front-end and `--trust`/`--max-turns` are unverified (`vibe-headless.ts:434-436`). PR-1 emits only verified flags (`--prompt-file`, `--model`, `--thinking`, `--workdir`, `--auto-approve`, `--output streaming`, `--time-limit`).
- `BRLP-PR-BASE` — `acknowledge`: `#1296` merged and `0.33.0` published; PR `#1298` is retargeted to `main` and `origin/main` is merged in. Live `bwrap` namespace test stays listed as a residual for a host Linux runner.
- `BRLP-VALIDATION` — `acknowledge`: `typecheck-cluster-mesh`, `lint-cluster-mesh` (0 errors, 0 warnings in `lane-pilot`), `build-cluster-mesh`, and `test-cluster-mesh SCOPE=tests/workstation` (54 passed, 6 skipped for absent `git`/`bwrap` in `node:24-bookworm-slim`) all passed. Real `/usr/bin/git` AT-B2/AT-B4 (including redirected `.git`, python shebang, sibling commit survival), end-to-end supervisor (real `~/.gemini/antigravity-cli` bounded copy-in, receipts, mirror dir, N1 cleanup), and AT-N2 CLI (Node 22 refused exit 75; Node 24.18.0 `doctor` exit 0) passed on host Node 24.18.0. Post-merge `0.36.0` re-validation passed: `typecheck-cluster-mesh`, `lint-cluster-mesh`, `build-cluster-mesh`, `tests/workstation` (54 passed, 6 skipped), `tests/modules` (108/108), `tests/engram-memory/h2a-registry-entry.spec.ts` (1/1), and `artifacts-tuple.spec.ts` / `prepare-artifacts.spec.ts` / `siblings.spec.ts` (42 passed, 3 skipped; note parallel `tests/packaging` was stopped due to kiri contention after those passed). Live `bwrap` namespace test remains a residual for a host Linux runner.
- `BRLP-MISTRAL-FIX` — `acknowledge`: Addressed Mistral cross-review (`REVIEW-mistral.md` at `9f6e6a6f2`):
  - **BLOCKER-1 (M4)**: Added `createFileCapacityAdmission` (flock-guarded `<stateDir>/capacity/reservations.json` with atomic writes and dead-PID pruning) and wired it through `index.ts` (foreground + preflight), `cli.ts` (`_supervise`), and `supervisor.ts` (`executeSupervisedLane` default). Concurrent `executeSupervisedLane` test at `maxTotalLanes - 1` added.
  - **BLOCKER-2 (B5)**: Fail-closed caller identity — `verifyCallerCgroup` refuses (`lane-nested-caller-forbidden`, exit 75) whenever `ipcSocket` + `peerCredReader` is not wired; removed `process.ppid` from `cli.ts`. Known residual in PR-1: real `SO_PEERCRED`/`pidfd` IPC wiring is deferred to the CM1a supervisor programme.
  - **Majors M1–M4**: M1 refuses linked worktrees nested inside the main checkout tree (`worktree.ts`); M2 awaits detached `systemd-run` spawn handshake with bounded timeout, releases the worktree lock immediately on failure, and serializes `lockRef` so `_supervise` stamps its own PID and releases the lock on exit; M3 filters `h2a-` units before `systemctl show` alongside the file-backed capacity store; M4 extends `AI_TRAILER_RE` to cover `Generated by Mistral Vibe`, `Generated with [Claude Code]`, `Generated-By:`, `Co-author`/`Co-authored by` variants, `Claude-Session:`, Claude URLs, and `🤖`.

## AI Flaky tests
- None accepted.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single builder clone on `feat/cluster-mesh-lane-pilot`)
- [ ] **Multi-branch**
- Rationale: Single cohesive capability inside `@sentropic/cluster-mesh/workstation/lane-pilot` with strict atomic commits (<150 prod lines each).

## UAT Management (in orchestration context)
- Not a UI/web-app PR; qualification is unit tests, Linux namespace acceptance tests (`bwrap`), typecheck, lint, and build.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `AGENTS.md`, `rules/MASTER.md`, `rules/workflow.md`, `carbon-v2-output.md`, and `REVIEW-v2-opus55.md`.
  - [x] Verify branch `feat/cluster-mesh-lane-pilot` stacked on `feat/cluster-mesh-workstation-core` (`dd3dbc09b`).
  - [x] Confirm ports `API_PORT=9701 UI_PORT=6001 MAILDEV_UI_PORT=1701 ENV=test-lane-pilot` and `DOCKER_CONTEXT=kiri`.
  - [x] Audit both repos for existing egress proxy/relay capability; record M1 deferral in Feedback Loop.
  - [x] Initialize `BRANCH.md` from `plan/BRANCH_TEMPLATE.md` with scope boundaries.

- [x] **Lot 1 — Policy, worktree, caller identity, admission (A.1-A.3, B5, M4, N3 lock)**
  - [x] Implement `types.ts` and `policy.ts` (defaults, model allowlist, `0600` config loader, `dockerApprovedRepos`).
  - [x] Implement `worktree.ts` (linked worktree check, external lock `<stateDir>/locks/<sha256>.lock` per N3, reject nested worktrees per M1, lock rehydration per M2) and `caller-cgroup.ts` (`h2a-agents-lanes.slice` check, fail-closed `SO_PEERCRED` gate per B5).
  - [x] Implement `admission.ts` (disk/docker/lane-slice counts excluding conductors, cross-process flock-guarded `createFileCapacityAdmission` wired at scope entry per M4).

- [ ] **Lot 2 — Profile gate & cage confinement (A.4-A.6, B1, B3, M2, N1)**
  - [x] Implement `profile-gate.ts` (shared flock slots 6/12, FIFO queue, `quota-block` exit 75, MemAvailable/PSI guard, 13 s `agy-start.lock`).
  - [x] Implement `cage-sockets.ts` (`--tmpfs /run`, RO `/run/systemd/resolve`, `--dev /dev`, namespace flags, env allowlist, M2 docker opt-in).
  - [x] Implement `cage-mounts.ts` (`--tmpfs $HOME` + RO allowlist, N1 per-lane copy-in CLI state & ephemeral caches, B4 RO commonGitDir + private gitdir mounts).

- [ ] **Lot 3 — Out-of-cage git audit & CLI profiles (A.7-A.9, B2, B4, M3)**
  - [x] Implement `git-audit.ts` (lane-private `clone --shared`, safe alternate-object audit without `<wt>/.git` or lane config, author/trailer/extension+shebang Python checks, `refs/lanes/<runId>` promotion).
  - [x] Implement `profiles/agy.ts` (Helium pins, safety argv, `trustedWorkspaces`, M3 pipe-only auth/403/ToS/denial detection, `quota-block` trip, deduped notice).
  - [x] Implement `profiles/vibe.ts` (Mistral 5 Flash pins, verified argv, `0400` MCP-disabled `config.toml`, `/proc` cmdline check, `MISTRAL_API_KEY` envFile loader).

- [ ] **Lot 4 — Scope lifecycle, supervisor, runtime pin, CLI, package bump (A.10-A.12, N2, N3)**
  - [x] Implement `scope-runner.ts` (transient supervisor user service, `h2a-agents-lanes.slice` lane scope, orphan reaper) and `teardown.ts` (compose down -v).
  - [x] Implement `supervisor.ts` (post-gate timers, 1 s pipe+CPU idle watchdog, SIGTERM/SIGKILL reap, audits, N1 discard, atomic `result.json` + `.lane.json` + `.done`).
  - [x] Implement `runtime-pin.ts` (Node >= 24.15.0 guard + pinned install plan), `doctor.ts`, and `index.ts` (`LanePilotPort`).
  - [x] Implement `cli.ts` (`run`, `status`, `doctor`, `_supervise`), `scripts/install-lane-pilot.sh`, export `./workstation/lane-pilot` + bin `cluster-mesh-lane`, bump version to `0.36.0` with ranges and lockfile sync.

- [x] **Lot 5 — Unit & Linux namespace acceptance tests**
  - [x] Add `tests/workstation/lane-pilot-policy.spec.ts` (A.1, N2).
  - [x] Add `tests/workstation/lane-pilot-admission.spec.ts` (A.2, A.3, B5, M4, N3 lock).
  - [x] Add `tests/workstation/lane-pilot-gate.spec.ts` (A.4).
  - [x] Add `tests/workstation/lane-pilot-cage.spec.ts` (A.5, A.6, B1, B3, M2, N1).
  - [x] Add `tests/workstation/lane-pilot-git-audit.spec.ts` (A.7, B2, B4).
  - [x] Add `tests/workstation/lane-pilot-profiles.spec.ts` (A.8, A.9, M3).
  - [x] Add `tests/workstation/lane-pilot-supervisor.spec.ts` (A.10, A.11, A.12, N3 service/reaper, doctor, CLI).
  - [x] Update `tests/workstation/package-surface.spec.ts` and `tests/workstation/subpath-imports.spec.ts`.

- [x] **Lot 6 — Final validation & draft PR**
  - [x] Run bounded `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make build-cluster-mesh`, and `make test-cluster-mesh` (`ENV=test-lane-pilot`).
  - [x] Push `feat/cluster-mesh-lane-pilot` and open draft PR against `feat/cluster-mesh-workstation-core`.
  - [x] Merge `origin/main`, keep `0.36.0` with ranges, fix Mistral review blockers/majors, re-run affected tests, push, and drive CI green.
  - [x] Run `make clean-node-modules` and `make down ENV=test-lane-pilot`.
