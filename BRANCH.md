# Feature: JI-1 — Joint host for Pages and Remote

## Objective
One program that runs Pages alone, Remote alone, or both: one supervisor and one thread per function. A function that fails must not stop the other one, within the limits stated by the design (`DESIGN.md` 3.4).

## Scope / Guardrails
- Scope limited to `apps/joint/**`, lane JI-1 of pull request C.
- No migration. No npm dependency, no lock file.
- Make-only workflow, no direct Docker commands.
- Development and tests in the clone `tmp/clones/joint-host`, never on root `ENV=dev`.
- Every `make` command gives the three ports and ends with `ENV=test-joint-host`.
- Local runs stay scoped, one heavy run at a time; the full suites run in GitHub CI.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `apps/joint/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `apps/joint/Dockerfile`, `apps/joint/Dockerfile.dockerignore`, `apps/joint/image.mk`, `apps/joint/tests/image/**` (lane JI-2)
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/workflows/**`
  - `packages/**`, `api/**`, `ui/**`, `scripts/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none
- **Exception process**:
  - Declare exception ID `BRJI1-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [ ] `attention` JI1-D1: a silent thread is detected with `/healthz`, not `/readyz` (3.6). `/readyz` waits for PostgreSQL, and 3.4 forbids a restart when PostgreSQL is down.
- [ ] `attention` JI1-D2: three states added: `starting`, `unavailable` and `stopped`. Without the first two, `/functions` would say `serving` for a function that answers 503. `stopped` is shown only while the program ends.
- [ ] `attention` JI1-D3: `/startupz` also accepts a function that failed or answers 503 (3.6 says serving or refused only). Otherwise kubelet would end the pod, and the healthy function with it, after 60 s.
- [ ] `attention` JI1-D4: a `locked` Remote keeps the pod ready, as Remote does today (`packages/remote/src/health/probes.ts`).
- [ ] `attention` JI1-D5: the host sets `REMOTE_UI_DIST_DIR` when it is absent, because Remote looks under the current directory (`packages/remote/src/main.ts:365`).
- [ ] `attention` JI1-D6: 3.4 says that Pages does not restart when PostgreSQL is down. Today it restarts once per lost comments connection: `packages/pages/server/comments/driver.ts:81` has no `error` listener. Fix given to JP-1 (`feat/pages-pool-error`, pull request A). `tests/pages-alone.test.ts` accepts one restart; lower the bound to 0 when A holds the fix.
- [ ] `attention` JI1-D7: a function that has served for 60 s starts again from the 1 s delay. Otherwise three failures, even weeks apart, would make every later restart wait 30 s.
- [ ] `attention` JI1-D8: a `PAGES_*` name that Pages does not read is not passed on; its name is logged. An unknown `JOINT_*` name stops the start.
- [ ] `attention` JI1-D9, memory, what is guaranteed: a function whose JavaScript memory grows step by step is ended alone and started again after 1 s, then 5 s, then 30 s. The other function keeps its thread. The supervisor reads each thread every 50 ms and acts above 384 MB for Pages (limit 448) and 192 MB for Remote (limit 256). Condition: less than 64 MB more between two readings. The largest rise measured in a JavaScript loop is 55 MB; a supervisor that gets no processor time for longer could still miss it. At rest the real functions hold 30 MB (Pages) and 28 MB (Remote). `/functions` shows `lastRestart: memory`.
- [ ] `attention` JI1-D10, memory, what is NOT guaranteed: one allocation larger than what is left under the limit, or a fill inside one long native call, can end the whole process. The pod then starts again and both functions are away. Tested with one allocation above the limit: exit code 139 when the program is process 1, as in the pod (134 or SIGABRT otherwise), so Kubernetes sees a failure and starts the container again. Time away: Pages alone needs 0.3 s from the start of the process to its first service on this workstation, with a stand-in for PostgreSQL; the delay added by Kubernetes on the cluster is unknown. Kubernetes adds a growing delay when it happens again.
- [x] `closed` JI1-D11: `resourceLimits` alone does not contain a thread (CI job 157332687072). Node 26 asks the thread to end and grants 16 MB more; when a collection ends above that, V8 aborts the process (`node_worker.cc`, `Worker::NearHeapLimit`; `heap.cc`, `CheckHeapLimitReached`). In that job: limit 64 MB, 81.6 MB held. Not reproduced locally, 60 runs with 1.5, 2 and 4 processors, and intermittent in CI: the correction is proven by repetition, not by one green run. Locally, 80 slow fills out of 80 were cut in time, 40 of them with every processor busy; the most held was 399 MB of 448 and 208 MB of 256.
- [ ] `attention` JI1-D12: the guard reads the JavaScript heap of each thread only. Buffers, native memory, the main thread and the total of the process are not covered: only the container limit counts them, and the kernel then ends the whole process. The guard on the total belongs to JI-4.
- [ ] `attention` JI1-D16: the guard rests while the program stops, and for a function that is refused or superseded, so that a planned roll does not lock Remote. The stop has its own limit: 10 s for Pages, 15 s for Remote.
- [x] `closed` JI1-D13, closed by J2-4: a valid JSON publication of 64 MiB can pass 384 MB (395 to 398 MB measured with one non-Latin character in each of the 40 files, before the lists of numbers built by `packages/artifacts/src/profile/validation.ts:122`). J2-4 caps the size of JSON publications below the threshold and must land before both functions share a pod; the correction in `packages/artifacts` comes after the landing.
- [ ] `attention` JI1-D14: memory settings, in MB: `JOINT_PAGES_MEMORY_MB`, `JOINT_PAGES_MEMORY_CUT_MB`, `JOINT_REMOTE_MEMORY_MB`, `JOINT_REMOTE_MEMORY_CUT_MB`. The start is refused unless the cut is at least 64 MB below the limit. The container needs the limits of the enabled threads plus about 250 MB (figure of the design, not measured).
- [ ] `attention` JI1-D15: a Remote start failure is final only when Remote refuses its configuration; anything else is tried again. One case stays final by mistake: when the file of the pinned node's public key cannot be read, Remote itself reports a refused configuration (`packages/remote/src/main.ts:293`). Owner: Remote.

## AI Flaky tests
- None: this branch touches no AI path.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: JI-1 (program) and JI-2 (image) share no file; JI-2 gathers both in pull request C.

## UAT Management (in orchestration context)
- **Multi-branch**: no UAT on this sub-branch; acceptance happens in preprod with the joint image.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, `DESIGN.md` 2.1, 3.1 to 3.7, 5.1 and 5.4.
  - [x] Confirm the clone, the branch and the ports 8767, 5167, 1067.
  - [x] First test on the runtime image, new: `apps/joint/tests/worker-typescript.test.ts`.

- [x] **Lot 1 — Joint program**
  - [x] `src/config.ts`: `JOINT_FUNCTIONS`, one variable list per thread, secrets removed from the supervisor.
  - [x] `src/supervisor.ts`, `src/protocol.ts`: start, stop, restart with delay, state per function.
  - [x] `src/health.ts`: `/livez`, `/startupz`, `/readyz`, `/functions` on 9091, and the local checks.
  - [x] `src/pages-worker.ts`, `src/remote-worker.ts`, `src/main.ts`.
  - [x] Lot gate:
    - [x] `make -f apps/joint/Makefile typecheck-joint lint-joint API_PORT=8767 UI_PORT=5167 MAILDEV_UI_PORT=1067 ENV=test-joint-host`
    - [x] **Host tests** (scoped: `make -f apps/joint/Makefile test-joint SCOPE="tests/<file>" API_PORT=8767 UI_PORT=5167 MAILDEV_UI_PORT=1067 ENV=test-joint-host`)
      - [x] New: `tests/config.test.ts`
      - [x] New: `tests/supervisor.test.ts`
      - [x] New: `tests/health.test.ts`
      - [x] New: `tests/remote-worker.test.ts`
      - [x] New: `tests/pages-alone.test.ts` (real Pages server)
      - [x] New: `tests/remote-real.test.ts` (real Remote from the published image, with the real Pages)
      - [x] New: `tests/memory.test.ts`, slow fill (`JOINT_FILLS`, 20 by default for each case), sudden fill and exit code
      - [x] Existing: `tests/worker-typescript.test.ts`
      - [x] Sub-lot gate: `make -f apps/joint/Makefile test-joint API_PORT=8767 UI_PORT=5167 MAILDEV_UI_PORT=1067 ENV=test-joint-host`
    - [x] **API tests**: none touched.
    - [x] **UI tests**: none touched.
    - [x] **E2E tests**: none touched; the image tests belong to JI-2 and JI-4.

- [x] **Lot 1b — Review corrections (`.tmp/rv/pages-ji/REVIEW-JI1-wonder.md`) and memory guard**
  - [x] I-1: only a refused configuration is final; every other Remote start failure is tried again.
  - [x] M-1 to M-6: a check that throws, ports of Remote, delay reset after 60 s of service, status 200 and cadence, free ports in the suites, state `stopped`.
  - [x] Heap of each thread read every 50 ms, cut below the limit, `lastRestart` in `/functions`.
  - [x] Red then green on `tests/config.test.ts`, `tests/health.test.ts`, `tests/supervisor.test.ts`, `tests/remote-worker.test.ts`: 17 failures on the old sources, 44 of 44 on the new ones.
  - [x] Second review (`REVIEW-JI1-delta.md`), D-1 to D-4: a stop under way is never cut short, a failed heap reading is tried again, the first cause wins, the log says "heap". Red then green: 3 failures on the old supervisor, 47 of 47 on the new one with `JOINT_FILLS=5`.

- [ ] **Lot 2 — Final validation**
  - [x] Whole `apps/joint` suite on `92072bebf`: 46 of 46, zero skip, with Pages of this branch and with Pages of pull request A (`ad6cedb9f`).
  - [x] Remove the test volumes; push; report the head to the conductor.
  - [ ] Pull request C, its CI and the removal of this file belong to JI-2.
