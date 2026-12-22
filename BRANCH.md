# Feature: Single local service `sentropic-mesh` (memory plan, lot S1)

## Objective
Deliver the one local cluster-mesh service, `sentropic-mesh`, with memory as its first module and the existing h2a central as its second module, delivered off. Lot S1 of the memory plan; lot A5 integrates it and owns the PR.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/src/workstation/local/*.ts`, its unit asset and its tests.
- No migration, no API, UI or E2E change.
- Make-only workflow, no direct Docker commands. `DOCKER_CONTEXT=kiri`, one container suite at a time.
- Development happens in the clone `tmp/clones/mesh-local-service`, from `origin/main` `790290b3b`.
- `ENV=test-mesh-local-service` is always the last argument. No service is started, so no port is reserved.
- Node built-ins only. The specs pass on Node 22 without engram, SQLite or h2a.
- Nothing is installed, enabled, reloaded or written on the real workstation. Tests use temporary folders and fake module processes.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/workstation/local/{paths,frame,client,server,service,module-process,control,messaging,cli}.ts`
  - `packages/cluster-mesh/assets/local/sentropic-mesh.service`
  - `packages/cluster-mesh/tests/workstation/local-{paths,frame,service,module-process,control,messaging,unit}.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/workflows/**`
  - `package-lock.json`, `packages/cluster-mesh/package.json` (lot A5)
  - `packages/cluster-mesh/src/workstation/local/h2a/**` (h2a port)
  - `packages/cluster-mesh/src/memory-host/**` (lots A1 to A4)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none
- **Exception process**:
  - Declare exception ID `BRS1-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- [ ] `attention` S1-F1: the package version bump, the `cluster-mesh` command and `files: assets/local` belong to lot A5, so `enforce-package-bump` stays red on this branch alone.
- [ ] `attention` S1-F2: the Node 22 CI replay copies `src` and `tests` but not `assets`. The unit file spec skips its asset checks only when the whole `assets` folder is absent; the Node 24 suite always runs them.
- [ ] `attention` S1-F3: `setpriv --pdeathsig` ends the modules after a `kill -9` of the service. The Alpine test image has the BusyBox `setpriv`, without that option, so two specs skip there; they run on Debian and Ubuntu, so in the Node 22 replay of CI.
- [ ] `attention` S1-F4: the shared lock recovers a dead holder on ext4, xfs, btrfs and f2fs only, and with `/etc/machine-id` only, so `serve` refuses any other disk or machine. The workstation has both.
- [x] `clarification` S1-F5: plan corrected 21/12 20:41 after the first reading. Restarts never give up and `degraded` shows from the fifth failure on; after each exit, messaging asks `h2a central status --json`.
- [ ] `attention` S1-F6: swarm asked on 21/12 for the limits of the current loop (CPUWeight=1000, MemoryHigh=8G, MemoryMax=10G). They apply to a systemd scope that holds messaging only. The tests use a fake `systemd-run`, so swarm checks the real scope when the central joins the service.
- [ ] `attention` S1-F7: review of 21/12 (GO WITH CORRECTIONS on 0c74fd277). B1, B2, I1 to I4 and M1 to M7 are corrected in code and tests. B2 went further than the review: the shared lock also needs `/etc/machine-id`, so `serve` refuses without it. Proven on Debian, Node 24: full `tests/workstation` run at 9bf188f84 less one adapted test, 243 passed, 1 failed (that test, since fixed), 12 skipped. After the second review: `local-` specs 81 passed, 1 skipped, typecheck exit 0. Lint and Alpine not run on the last commits: left to CI.
- [ ] `attention` S1-F9: the memory module gets `--max-old-space-size=4096`, messaging keeps 1024. Measured by the designer on 21/12: about 9.9 KB of memory an event, on 1,600 events only; the full point of 1024, about 105,000 events, and the room of 4096, about 430,000 events, are extrapolated. Follow-up, not built: `status` and `doctor` carry no event count, so no warning is shown from 300,000 events.
- [ ] `attention` S1-F10: decision of 21/12 on BRMEM-Q10. A stop waits up to 45 s when memory still opens its journal and holds accepted messages, and also when it is too busy to say; messaging does not wait. Worst case: memory ends itself 45 s after the signal, closing of the journal included, or gets a SIGKILL at 46 s, so 14 s remain before `TimeoutStopSec=60`. A possible loss is shown by `status` and `doctor` until the next clean stop, with the date and time of the stop and the number if known. Limits: the memory module of lot A5 counts its own texts and gives the number to `holds`, and a loss by a power cut or by a crash outside a stop shows no notice.
- [ ] `attention` S1-F11: second review of 21/12 (GO WITH CORRECTIONS on 9bf188f84). N1 to N5 and N7 are corrected. Known and left for later: the last number of N5 can still reach the service after the end of the module, so an older number may show; N6, a second `restart` queued behind the first can act after its caller gave up; the memory module of the tests is a fake (I4); no check of the peer's process (M3); the import guard reads text (M7).
- [ ] `attention` S1-F8: `shared/locks.ts` does not export its list of filesystems and is outside this lot. `service.ts` holds a copy, and a test fails on any difference.

## AI Flaky tests
- N-A, no AI test.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: lots S1 and A1 to A4 build in parallel; A5 integrates them in one PR.

## UAT Management (in orchestration context)
- **Multi-branch**: no UAT on this sub-branch. Owner acceptance happens after publication, with section 12 of the plan.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the plan and the h2a central exit codes (`packages/h2a/src/cli.ts`, `classifyCentralServeExitCode`).
  - [x] Confirm the branch, the clone and the scope boundaries.
  - [x] Confirm command style: `make ... ENV=test-mesh-local-service` with `ENV` last.

- [x] **Lot 1 — Frozen interfaces (first push)**
  - [x] `paths.ts`: folders and sockets, private folder and socket checks.
  - [x] `frame.ts`: `LocalCallV1`, `LocalReplyV1`, size limit before parsing.
  - [x] `client.ts`: `CallLocal`, stable codes, socket checked before the token is sent.
  - [x] Lot gate:
    - [x] New `tests/workstation/local-paths.spec.ts`, `tests/workstation/local-frame.spec.ts`
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/local- ENV=test-mesh-local-service`

- [x] **Lot 2 — Server and module processes**
  - [x] `server.ts`: socket 0600, time limits, stale socket recovery, refusal by code only.
  - [x] `module-process.ts`: one child per module, waits from 1 s to 60 s between restarts, `degraded` from the fifth failure on, module side of the contract.
  - [x] Lot gate:
    - [x] New `tests/workstation/local-module-process.spec.ts`, `tests/workstation/local-service.spec.ts` (server part)
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/local- ENV=test-mesh-local-service`

- [x] **Lot 3 — Service, control, messaging, command, unit**
  - [x] `service.ts`: service lock, enabled modules, failure isolation.
  - [x] `control.ts`, `messaging.ts`, `cli.ts`, `assets/local/sentropic-mesh.service`.
  - [x] Lot gate:
    - [x] New `tests/workstation/local-{control,messaging,unit}.spec.ts`, `tests/workstation/local-service.spec.ts` completed
    - [x] A second `serve` refuses.
    - [x] Killing one module process leaves the other with the same pid, both ways.
    - [x] Stopping the service leaves a session launched by messaging alive.
    - [x] After a `kill -9` of the service, both modules end and the next start works.

- [ ] **Lot 4 — Final validation**
  - [ ] `make test-cluster-mesh SCOPE=tests/workstation ENV=test-mesh-local-service`
  - [x] `make typecheck-cluster-mesh ENV=test-mesh-local-service`
  - [ ] `make lint-cluster-mesh ENV=test-mesh-local-service`
  - [ ] `make down-volumes ENV=test-mesh-local-service`
  - [ ] API, UI and E2E tests: N-A, no file under `api/`, `ui/` or `e2e/` changes.
  - [ ] Push. No PR: lot A5 integrates the lots.
