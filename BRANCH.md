# Feature: Rooms, online rounds for the apps (`feat/cluster-mesh-rooms`)

## Objective
- [ ] Lot R1 of the rooms design: `@sentropic/cluster-mesh/rooms`, a service of short-lived game rooms (delivery 1: one node, in memory, WebSocket), and its contract `@sentropic/contracts/rooms`. A generic engine: no code of a game.

## Scope / Guardrails
- [x] Branch created from `a93c1d44e` (main after #1329); isolated clone `tmp/clones/rooms-r1`.
- [x] Make-only; `API_PORT=9187 UI_PORT=5587 MAILDEV_UI_PORT=1487 ENV=test-cluster-mesh-rooms` last. One heavy run at a time, through the shared lock of the workstation.
- [x] The contract is frozen, SHA-256 `50457831588b0eabe196572da316e649ec630f846ba27847d631d302cd62708c`, accepted by stp-games: `packages/contracts/src/rooms.ts` starts with it, byte for byte, and a test checks it.
- [x] Versions: contracts 0.3.4, cluster-mesh 0.49.0. #1334 (`feedbacks`) changes several of the same files: the second to merge takes the next versions and the next namespace index.
- [x] Not in this lot: `apps/rooms` (R2), SSE (delivery 2), `step` (delivery 4, refused), several nodes, voice, sign-in, deployment, any code of Remote, any new h2a code.
- [x] Merge only after the h2a cutover of 24 December 2026, with the approval of the owner.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/contracts/src/rooms.ts`, `packages/contracts/src/cluster-mesh-namespace.ts`, `packages/contracts/package.json`
  - `scripts/ci/consumer-locks.json` (the line of contracts 0.3.4)
  - `packages/cluster-mesh/package.json`, `packages/cluster-mesh/CHANGELOG.md`, `packages/cluster-mesh/src/memory/host-entry.ts` (the version)
  - `packages/cluster-mesh/src/connection/websocket.ts`, `packages/cluster-mesh/src/rooms/**`
  - `packages/cluster-mesh/src/compose/rooms.ts`, `packages/cluster-mesh/src/compose/disabled.ts`, `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/connection-websocket.spec.ts`, `packages/cluster-mesh/tests/rooms-*.spec.ts`, `packages/cluster-mesh/tests/fixtures/rooms/**`
  - `packages/cluster-mesh/tests/namespace-module-contract.spec.ts`, `packages/cluster-mesh/tests/packaging/**`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/package.json` (the pin of the candidate)
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/**`, `.track/**`, the sources of Remote.
- **Conditional Paths**: `package-lock.json`, `api/package-lock.json` (`BRRM-EX1`), `packages/cluster-mesh/tests/modules/registry.spec.ts` (`BRRM-EX2`).
- **Exception process**: `BRRM-EXn` below, with reason, impact and rollback, before the change.

## Feedback Loop
- [x] `BRRM-FL1` — `clarification`: contracts 0.3.3 packed from this base with `make pack-contracts` is byte-identical to the archive on npm (SHA-256 `ad87e624820a745149fad00643792d6ad3834c0d6fb5f83c5c767ce36e98bd7a`). Nothing has to be published before 0.3.4.
- [x] `BRRM-EX1` — exception: the versions of cluster-mesh and contracts, and the optional peer `ws`, in the two workspace locks. Reason: each version is recorded there, as in 0.48.3. Impact: no new package, `ws` is already locked in both. Rollback: revert the lines.
- [x] `BRRM-EX2` — exception: one version in `tests/modules/registry.spec.ts`. Reason: the test takes the next minor as the first one that the `comments` range refuses, and 0.49.0 is now inside the range. Impact: the same check, on 0.50.0. Rollback: revert the line.
- [x] `BRRM-EX3` — exception: `scripts/ci/frozen-registry.mjs`, one line of output in `scripts/ci/qualify-published-install.mjs`, and their tests. Reason: `ci-lockfile-installs.test.mjs` wants contracts 0.3.4 in `consumer-locks.json` in the commit that publishes it, and the consumers without its archive (chat-core, chat-ui) then ask npm for a version that it does not have: HTTP 502, so no pull request that raises contracts can be green, nor main until the publication ends. This is the first version of contracts since that rule. Impact: a version of ours that npm answers 404 for is not offered, so they resolve 0.3.3 as they do on npm; one request of 10 s at most for each of our packages. Each version left out is named in the output of the job, also by `scripts/ci/qualify-published-install.mjs`. Any other answer changes nothing. Rollback: revert the commit.
- [x] `BRRM-FL2` — `attention`: the locked tools of `test-cluster-mesh` do not hold `ws` at their first level, and adding it needs the `Makefile` and `scripts/ci/tool-locks.json`, which this branch does not touch. So `connection/websocket.ts` receives the `WebSocketServer` class from its host and never imports `ws`; the tests over real sockets take the copy that comes with `@sentropic/engram`.

## AI Flaky tests
- [x] Not applicable: no test calls a model.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch**, one owner. No UAT: no UI in this lot.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Design, trial, both reviews, the answer to stp-games and #1334 read; contracts 0.3.3 compared with npm (`BRRM-FL1`).
- [x] **Lot 1 — Contract**
  - [x] `packages/contracts/src/rooms.ts`: the frozen block, then `connect` for the browser; entry `./rooms`; namespace `/rooms`; version 0.3.4.
- [x] **Lot 2 — Service**
  - [x] `src/connection/websocket.ts`: admission, bounded writing, bounded closing.
  - [x] `src/rooms/{ticket,rules-process,runner,engine,index}.ts`, `src/compose/rooms.ts`, exports and version 0.49.0.
- [x] **Lot 3 — Tests** (`make test-cluster-mesh SCOPE=tests/<file> ENV=test-cluster-mesh-rooms`)
  - [x] New: `connection-websocket.spec.ts`, `rooms-{ticket,engine,runner,realm,games,late,reload,connect,privacy}.spec.ts`, `packaging/rooms-consumer.spec.ts`.
  - [x] Updated: `namespace-module-contract.spec.ts`, `packaging/pages-consumer.spec.ts`, `packaging/fixtures/selected/*`, `workstation/package-surface.spec.ts`.
  - [x] API, UI and E2E tests: not applicable, nothing is mounted there.
- [ ] **Lot 4 — Final validation**
  - [ ] `make typecheck-contracts`, `make pack-contracts`, `make lint-cluster-mesh`, `make typecheck-cluster-mesh`, scoped tests.
  - [ ] Draft pull request; its CI is read and the red jobs caused by the branch are corrected, with `validate-remote` and `validate-joint` whole.
  - [ ] Merge: not by this branch owner.
- [ ] **Lot 5 — Corrections after the independent review**
  - [x] `BRRM-EX3`: each version left out is named in the job, the request is bounded, any other answer keeps the version.
  - [x] Engine: 60 messages and 16,384 bytes in any second, not in those of the clock.
  - [ ] WebSocket endpoint: a handshake that throws refuses its socket only.
  - [ ] `connect`: `retry()` during an attempt makes a fresh one; the frozen block is unchanged; new integrity of contracts 0.3.4.
  - [ ] Runner: loaded only by an answer without an error; a script that does not load ends its rooms at once.
