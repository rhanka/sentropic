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
- [ ] `attention` JI1-D2: two states added, `starting` and `unavailable`. Without them `/functions` would say `serving` for a function that answers 503.
- [ ] `attention` JI1-D3: `/startupz` also accepts a function that failed or answers 503 (3.6 says serving or refused only). Otherwise kubelet would end the pod, and the healthy function with it, after 60 s.
- [ ] `attention` JI1-D4: a `locked` Remote keeps the pod ready, as Remote does today (`packages/remote/src/health/probes.ts`).
- [ ] `attention` JI1-D5: the host sets `REMOTE_UI_DIST_DIR` when it is absent, because Remote looks under the current directory (`packages/remote/src/main.ts:365`).
- [ ] `attention` JI1-D6: 3.4 says that Pages does not restart when PostgreSQL is down. Today it restarts once per lost comments connection: `packages/pages/server/comments/driver.ts:81` has no `error` listener. Fix given to JP-1 (`feat/pages-pool-error`, pull request A). `tests/pages-alone.test.ts` accepts one restart; lower the bound to 0 when A holds the fix.
- [ ] `attention` JI1-D7: a function that has served for 60 s starts again from the 1 s delay. Otherwise three failures, even weeks apart, would make every later restart wait 30 s.
- [ ] `attention` JI1-D8: a `PAGES_*` name that Pages does not read is not passed on; its name is logged. An unknown `JOINT_*` name stops the start.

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
      - [x] Existing: `tests/worker-typescript.test.ts`
      - [x] Sub-lot gate: `make -f apps/joint/Makefile test-joint API_PORT=8767 UI_PORT=5167 MAILDEV_UI_PORT=1067 ENV=test-joint-host`
    - [x] **API tests**: none touched.
    - [x] **UI tests**: none touched.
    - [x] **E2E tests**: none touched; the image tests belong to JI-2 and JI-4.

- [ ] **Lot 2 — Final validation**
  - [x] Whole `apps/joint` suite on `92072bebf`: 46 of 46, zero skip, with Pages of this branch and with Pages of pull request A (`ad6cedb9f`).
  - [x] Remove the test volumes; push; report the head to the conductor.
  - [ ] Pull request C, its CI and the removal of this file belong to JI-2.
