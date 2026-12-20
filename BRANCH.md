# Feature: Remote V6 cluster-mesh takeover (0.37.0, PR-S-CM2)

## Objective
- [ ] Deliver PR-S-CM2 of the Remote re-cut in `@sentropic/cluster-mesh@0.37.0`: verbatim move of the h2a auth stack (deleting `#1296` rewrites), `workstation/link` node adapter over `createTrunkLinkOwner` plus `catalogue-watch` move, `workstation/run-proof` with OS evidence reader and Claude/Muse qualification, `workstation/consent` with D5 fix and workspace-link resolver, `workstation/runner` policy, and committed remote-scope proof tooling with `isProductionPath` parity test.

## Scope / Guardrails
- [ ] Branch `feat/cluster-mesh-remote-cm2` verified from `origin/main` `67f5ff761a53d026d91578fdc969f7a529ae4648`.
- [ ] Version allocated by conductor: `@sentropic/cluster-mesh` `0.37.0` (`0.33.1`-`0.36.0` reserved by open PRs).
- [ ] Source repo `/home/antoinefa/src/h2a` is strictly read-only (`origin/main` `d34082bb40dfdb364c2631a8a50b46ef27f3d09e`).
- [ ] All commands via `make` targets with `DOCKER_CONTEXT=kiri`, `API_PORT=9731 UI_PORT=6031 MAILDEV_UI_PORT=1731 ENV=test-remote-cm2` (ENV last, never `ENV=dev`).
- [ ] Atomic commits <= 150 lines except verbatim moves declared as `BRCM2-EXn`.
- [ ] Zero Python; selective `git add` then separate `make commit MSG="..."`; no attribution trailers; never rebase/force.
- [ ] 90% cumulative split is indicative per owner foundation; PR body reports measured cumulative and net-new split from committed tooling.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/src/workstation/**`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/workstation/**`
  - `packages/cluster-mesh/tests/remote/trunk-operational-inventory.spec.ts`
  - `packages/cluster-mesh/tests/remote/trunk-ownership-closure.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `scripts/remote-scope-count.mjs`
  - `scripts/remote-scope-manifest.json`
  - `scripts/remote-scope-exceptions.json`
  - `scripts/remote-scope-count.test.mjs`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] `BRCM2-EX1`: Verbatim move of h2a auth-token, refresh-lock, enroll-flow, oauth-pkce, publish-errors, publish-config, remote-profile, bind-decision, workspace-binding, and tests from `h2a` `origin/main` `d34082bb40` (>150 lines per move commit). Rationale: binding REVIEW-opus55 mandate requires verbatim moves with tests rather than rewrites; splitting files breaks verbatim fidelity. Impact: new files under `packages/cluster-mesh/src/workstation/enrolment-client/` and `tests/workstation/`; `#1296` rewrites deleted. Rollback: `git revert` the move commit(s).
  - [x] `BRCM2-EX2`: Verbatim move of h2a `keyring.ts`, `node-key.ts`, `durable.ts`, `local-files/locks.ts` (2 import lines adapted only), and `local-files/succession-lock.ts` (byte-identical) from `h2a` `origin/main` `d34082bb40`, plus the 22-line `shared/request-lock-budget.ts` AsyncLocalStorage carrier matching `handover/mutation.js` (>150 lines). Rationale: replaces the initial 160-line `shared/locks.ts` rewrite (Mistral Blocker 1) so hard-link owner publication, death proof on qualified storage, generation revalidation, quarantine copy, and clause-24 keyring locking are preserved verbatim. Impact: replaces `shared/locks.ts` and adds `shared/succession-lock.ts`, `shared/request-lock-budget.ts`, and `tests/workstation/locks.spec.ts`. Rollback: `git revert` the move commit(s).
  - [x] `BRCM2-EX3`: Verbatim move of h2a `catalogue-watch.ts`, `catalogue-plan.ts`, `catalogue.ts`, `exclusions.ts`, `share-allowlist.ts`, `canonical.ts`, `remote-agent/types.ts` (1 import line adapted), `remote-agent/trunk-contract.ts` (1 import line adapted), and `workstation/link` node adapter over `createTrunkLinkOwner` (>150 lines), plus `trunk-contract-types.ts` extracting the 3 provider interfaces from `trunk-client.ts:252-310`. Sequencing before PR-H2: the remaining 8 trunk-client stack files (`trunk-client.ts` 2,523 L, `trunk-instance.ts` 633 L, `trunk-authority.ts` 332 L, `trunk-websocket.ts` 121 L, `trunk-pong-anchor.ts` 85 L, `terminal-output.ts` 496 L, `terminal-input-log.ts` 665 L, `trunk-credit.ts` 175 L) are NOT moved in PR-S-CM2 and MUST be moved verbatim in follow-up **PR-S-CM3** before PR-H2 deletes them — zero shims in h2a. Impact: adds `shared/canonical.ts`, `link/types.ts`, `link/trunk-contract-types.ts`, `link/trunk-contract.ts`, `tests/workstation/trunk-contract.spec.ts`, and exports them via `./workstation/link`. Rollback: `git revert` the move commit(s).
  - [x] `BRCM2-EX4`: Touch `.github/workflows/ci.yml` to add new `./workstation/*` subpaths (`./workstation/link`, `./workstation/run-proof`, `./workstation/runner`, `./workstation/consent/tty`) to the Node 22 verification step added in PR `#1296`. Rationale: keeps Node 22 compatibility mechanically verified for every new workstation subpath. Impact: `.github/workflows/ci.yml` workstation Node 22 matrix list only. Rollback: `git revert` the CI commit.
  - [x] `BRCM2-EX5`: Update `package-lock.json` root cluster-mesh version entry (`0.33.0` -> `0.37.0`). Rationale: keeps workspace lockfile aligned with `packages/cluster-mesh/package.json`. Impact: version metadata only. Rollback: `git revert` the version bump commit.

## Feedback Loop
- [ ] `acknowledge`: `REVIEW-opus55` D5 fix enforced in `workstation/consent`: flush type-ahead before prompt, treat Enter/default/EOF as deny, approve only when exact displayed confirmation code is typed.
- [ ] `acknowledge`: `REVIEW-opus55` D4 fix enforced in `scripts/remote-scope-manifest.json`: `workspace-store` excluded from numerator; every move source counted on h2a side until deleted in PR-H2.
- [ ] `acknowledge`: `REVIEW-opus55` finding #2 fixed: `#1296` `enrolment-client` rewrites (`token-store.ts`, `pkce.ts`, `refresh-lock.ts`, `node-key.ts`) deleted in favor of verbatim h2a moves keyed per issuer/cluster.
- [ ] `clarification`: `packages/cluster-mesh/src/memory/host-entry.ts` keeps `packageVersion` synced with `package.json` (`0.37.0`); verify no other internal test pins `0.33.0`.

## AI Flaky tests
- [ ] Deterministic unit/conformance tests only; no live AI calls in PR-S-CM2.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single builder lane on `feat/cluster-mesh-remote-cm2`)
- Rationale: all four deliverables share package exports, version bump `0.37.0`, and proof tooling manifest.

## UAT Management (in orchestration context)
- [ ] Library and tooling PR; no browser UI changes. Validation runs via `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make test-cluster-mesh`, `make build-cluster-mesh`, `make pack-cluster-mesh`, and `node --test scripts/remote-scope-count.test.mjs`.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & BRANCH.md**
  - [x] Verify branch `feat/cluster-mesh-remote-cm2` at `origin/main` `67f5ff761a`.
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `carbon-output.md`, `REVIEW-opus55.md`, `REVIEW-helium.md`.
  - [x] Write `BRANCH.md` from `plan/BRANCH_TEMPLATE.md` with scope boundaries and `BRCM2-EX1..5`.
  - [x] Confirm `DOCKER_CONTEXT=kiri`, `API_PORT=9731 UI_PORT=6031 MAILDEV_UI_PORT=1731 ENV=test-remote-cm2`.

- [x] **Lot 1 — Auth stack verbatim moves (delete #1296 rewrites)**
  - [x] Move `auth-token.ts`, `refresh-lock.ts`, `enroll-flow.ts` + tests from h2a (`BRCM2-EX1`).
  - [x] Move `publish-errors.ts`, `publish-config.ts`, `oauth-pkce.ts` (loopback, refresh grant, ID-token validation) (`BRCM2-EX1`).
  - [x] Move `remote-profile.ts`, `bind-decision.ts`, `workspace-binding.ts` + tests (`BRCM2-EX1`).
  - [x] Move `keyring.ts`, `node-key.ts`, `durable.ts`, `locks.ts` and keep `enrolment-record.ts` for `ceremony.ts` / `status-gate.ts` (`BRCM2-EX2`).
  - [x] Delete `#1296` rewrites (`token-store.ts`, `pkce.ts`, old `refresh-lock.ts`, old `node-key.ts`) and rewire `enrolment-client/index.ts`.
  - [x] Update `tests/workstation/enrolment-client.spec.ts` and run moved auth tests under Vitest.

- [x] **Lot 2 — `workstation/link` node adapter + `catalogue-watch` move**
  - [x] Add `packages/cluster-mesh/src/workstation/link/` node adapter over `createTrunkLinkOwner` (no second sequencer/owner) + status file helpers.
  - [x] Move `catalogue-watch.ts` and minimal pure/local helpers (`catalogue-plan.ts`, `catalogue.ts`, `exclusions.ts`, `share-allowlist.ts`) (`BRCM2-EX3`).
  - [x] Add `tests/workstation/link.spec.ts` covering handshake, catalogue emission, reconnect reset, credit/terminal forwarding, and status file.
  - [x] Update `tests/remote/trunk-operational-inventory.spec.ts` and `trunk-ownership-closure.spec.ts` for new `trunk/index.ts` edges.

- [x] **Lot 3 — `run-proof`, OS evidence reader, CLI qualification, consent D5, workspace-link, runner**
  - [x] Add `packages/cluster-mesh/src/workstation/run-proof/` (10-field tuple verifier, HMAC `runId`, OS `/proc` + macOS `sysctl` reader, Claude V11 + Muse V12 + generic CLI qualification manifests) + `tests/workstation/run-proof.spec.ts`.
  - [x] Extend `packages/cluster-mesh/src/workstation/consent/` with D5-safe prompt engine (type-ahead flush, Enter/default deny, displayed code approval), POSIX `/dev/tty` engine, `/h2a:rc` physical-human line recognizer (V14), ANSI banner & token-free URL builder (V15, no QR), and workspace-link resolver + tests.
  - [x] Add `packages/cluster-mesh/src/workstation/runner/` (record-driven V8a and consent-scoped V8b controller) + `tests/workstation/runner.spec.ts`.

- [x] **Lot 4 — Remote-scope proof tooling**
  - [x] Add `scripts/remote-scope-manifest.json` (both repos, every move source counted on h2a side, `workspace-store` excluded).
  - [x] Add `scripts/remote-scope-exceptions.json` (per-file justification ledger).
  - [x] Add `scripts/remote-scope-count.mjs` (cumulative file-state + net-new diff + G0 footnote).
  - [x] Add `scripts/remote-scope-count.test.mjs` including `isProductionPath` parity test vs h2a `scripts/check-prod-lines.mjs`.

- [ ] **Lot 5 — Package surface, version `0.37.0`, CI wiring, PR & verification**
  - [x] Export `./workstation/link`, `./workstation/run-proof`, `./workstation/runner`, `./workstation/consent/tty` in `packages/cluster-mesh/package.json`.
  - [x] Bump `packages/cluster-mesh/package.json` `0.33.0` -> `0.37.0`, update `CHANGELOG.md`, `README.md`, `src/memory/host-entry.ts`, `tests/workstation/package-surface.spec.ts`, `tests/workstation/subpath-imports.spec.ts`.
  - [x] Update `.github/workflows/ci.yml` Node 22 check list (`BRCM2-EX4`).
  - [ ] Run `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make test-cluster-mesh`, `make build-cluster-mesh`, `make pack-cluster-mesh`, `make check-no-python`, and proof-tooling tests.
  - [ ] Run `make scope-check`, push branch, open draft PR with measured split, monitor CI green.

- [ ] **Lot 6 — Mistral cross-review fix round (`e462e00cdb`)**
  - [x] Align `comments` leaf peer range (`<0.38.0`), `registry.spec.ts` (`0.38.0`), and selected packaging fixture (`0.37.0`) to fix the 3 failing CI checks.
  - [x] Blocker 1: move h2a `local-files/locks.ts` and `local-files/succession-lock.ts` verbatim into `workstation/shared/` with `request-lock-budget.ts` seam and tests; update `BRCM2-EX2` and exception ledger.
  - [x] Blocker 2: move h2a `canonical.ts`, `remote-agent/types.ts`, and `remote-agent/trunk-contract.ts` verbatim into `workstation/link/` (`+ trunk-contract-types.ts` and tests); record exact follow-up sequencing for the remaining trunk-client stack before PR-H2 (no shims).
  - [ ] Non-blocking: harden `presence-port.ts` with explicit allowlist field plan and add `ProviderEvidence` subset comment in `run-proof.ts`.
  - [ ] Update `scripts/remote-scope-manifest.json` and `scripts/remote-scope-exceptions.json`; re-verify split count.
  - [ ] Run cluster-mesh checks, push, update PR #1300 body, confirm CI green.
