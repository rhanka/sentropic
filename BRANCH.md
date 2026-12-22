# Feature: Remote empty page tells the truth

## Objective
When no workstation is connected, the Remote page shows the commands of PATH §2.3 that really connect one, built from the site's non-secret configuration values.

## Scope / Guardrails
- Scope limited to the Remote empty page and the authenticated site-connection values it consumes.
- Make-only workflow, no direct Docker/npm/Python commands.
- Branch work happens in this clone only (`feat/remote-empty-page`, baseline `fb7e72744`).
- Automated tests run on `ENV=test-remote-empty-page` (last argument), never on `dev`.
- Heavy make targets run one at a time under the prescribed `flock`.
- All new text in English; user-facing copy kept equal in meaning in French and English.
- No preprod value hard-coded in source; no secret and no owner id exposed to the page.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/remote/src/**`
  - `packages/remote/tests/**` except `packages/remote/tests/interop-gate/**` and `packages/remote/tests/browser-gate/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.github/**`
  - `packages/cluster-mesh/**`
  - `packages/auth-hono/**`
  - `packages/remote/deploy/**`
  - `packages/remote/tests/interop-gate/**`
  - `packages/remote/tests/browser-gate/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none (`packages/remote/package.json` is `private`, so the CI bump gate skips it)
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `BR01-EX1` / `acknowledge`: no version bump — `packages/remote/package.json` is `"private": true`, and the CI `enforce-package-bump` job skips private packages (`.github/workflows/ci.yml` bump check).
- `BR01-F1` / `acknowledge`: the enrolment command endpoint needs the client profile, which preprod does not have (PATH §2.5); the site-connection values come from the existing server configuration instead (`endpoint`, `meshId`, `tenantId`, `enrolmentRef`).
- `BR01-EX2` / `exception` (`packages/remote/deploy/README.md` only, granted by the conductor for this single documentation file): rationale — F6 of REVIEW-opus: the guide still describes `GET /api/v1/enrollment/command` as the empty page's trusted channel for the profile SHA-256 pin, an endpoint no running code uses. Impact — documentation only: one paragraph is corrected to state that the pin currently has no channel in the page. Rollback — revert the README commit; no code or runtime effect.

## AI Flaky tests
- Acceptance rule: only non-systematic provider/network/model nondeterminism may be accepted as flaky, with command, failing file and signature recorded here plus explicit user sign-off.
- No AI flaky suite is in scope for this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one lot (PATH lot D) on its own branch; the interop-gate lane works in another clone and stays untouched.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/remote-empty-page` at baseline `fb7e72744` (`origin/main`), clean tree.
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/subagents.md`, `rules/testing.md`, `plan/BRANCH_TEMPLATE.md`.
  - [x] Read PATH §2.3, §4 gap 9, §6 lot D (read-only file outside this clone).
  - [x] Trace `setCommand`/`update` callers and the sources of endpoint, mesh id, tenant id, enrolment reference.

- [x] **Lot 1 — Red tests for the truthful empty page**
  - [x] Update `packages/remote/tests/live-shell-ui.test.ts`: no-workstation state shows the §2.3 commands in English and French, copied exactly.
  - [x] Update `packages/remote/tests/live-shell-ui.test.ts`: connected workstation with no session shows only the share command.
  - [x] Add unit tests: shell quoting escapes a quote breakout, refuses control characters, names each missing value.
  - [x] Add the typed server-value tests (no secret, no owner id) to `packages/remote/tests/activation.test.ts` — a new test file would require listing it in `packages/remote/equivalence.json`, outside the allowed paths.
  - [x] Run the scoped tests and record the red evidence (both files failed on the old code: missing exports).

- [x] **Lot 2 — Server: typed non-secret site-connection values**
  - [x] Expose the enrolment reference from the existing enrollment store configuration.
  - [x] Serve `{ endpoint, meshId, tenantId, enrolmentRef }` on the authenticated site-connection endpoint, without requiring the client profile.
  - [x] No `packages/remote/package.json` bump: private package, CI bump gate skips it (`BR01-EX1`).

- [x] **Lot 3 — UI: empty page builds the real commands**
  - [x] `packages/remote/src/ui/catalogue/empty.ts`: build the §2.3 commands from the site values with safe shell quoting; name missing values and show no broken command.
  - [x] `packages/remote/src/ui/catalogue/index.ts` and `packages/remote/src/ui/shell/app.ts`: pass the typed values through.
  - [x] Keep the copy button, its failure message and the existing design-system classes.

- [x] **Lot 4 — Final validation**
  - [x] `make -f packages/remote/Makefile test-remote ENV=test-remote-empty-page` — 767 tests, 670 pass, 0 fail, 97 skipped.
  - [x] Typecheck and lint for the remote package through the same Makefile — both pass (`tsc --noEmit`).
  - [x] Record exact make results and unverified items here — not verified: browser gate and interop gate (other lane, untouched), live preprod behaviour, CI on the pull request.
  - [x] Push `feat/remote-empty-page` and open ONE draft pull request (never merge, never force-push).

- [ ] **Lot 5 — Review corrections (REVIEW-opus NO-GO on #1327)**
  - [x] F1/F5: `siteConnectionPath = '/api/v1/enrollment/site-connection'` everywhere (edge-routed, restores `Cache-Control: no-store`); edge-coverage and no-store tests.
  - [x] F2: offline workstation not shown as connected (broker-to-browser `offline` marker on `cat.snapshot.end`, emitted in `broker.ts` publish so the pinned relocated `broker/catalogue.ts` digest is preserved; h2a never receives catalogue records, so no shared-contract change).
  - [x] F3: omit `enrolmentRef` unless profile is `qualification`; production test.
  - [x] F9 (401 case): owner session without live claims is refused.
  - [x] F4: loading/failed/received states, retry at next connection.
  - [x] F6: `packages/remote/deploy/README.md` under `BR01-EX2`.
  - [x] F7/F8: feedback clearing, quoted placeholder and character refusal (tests in this commit).
  - [x] F9 (BRANCH): Lot 2 marked complete (its three items were already checked).
  - [x] Lot gate: `make -f packages/remote/Makefile test-remote ENV=test-remote-empty-page` — 777 tests, 680 pass, 0 fail, 97 skipped; `typecheck-remote` and `lint-remote` both pass (`tsc --noEmit`), after merging `origin/main` `d2f57d8b4` (merge commit `1ca3c54fc`). ENV carries the `test-` prefix the Makefile gate requires.
  - [ ] UAT (preprod, after deploy): empty page shows the §2.3 commands, not "Missing on this site"; offline workstation shows connection commands again.
  - [ ] UAT (preprod, after deploy): copied feedback clears when the shown command changes.

- [x] **Lot 6 — Delta review corrections (REVIEW-opus-delta NO-GO, REVIEW-opus-delta2 GO WITH CORRECTIONS on #1327)**
  - [x] D1: the broker-side `offline` marker is counted in the browser catalogue credit (`broker.ts` publish only; pinned `catalogue.ts`/`flow.ts`/`transport.ts` digests untouched), so the page acknowledgement of the wire bytes never exceeds what the server sent. Test: real `receiveWindow` page accounting against the real broker in `workspace-catalogue.test.ts` (red: socket closed `protocol-error`).
  - [x] D4 (broker): a node whose link is up but whose catalogue failed is cleared without the `offline` marker (the pinned `broker.test.ts` empty-catalogue expectation at invalidation is preserved); only a dropped link (`node.link` undefined) is marked offline, so the page does not propose `up` (which cancels shares) for a still-connected agent.
  - [x] D2: while the site refuses workstations (`mode: 'restricted'` — killed/quarantined/recovery-required latch, or predecessor barrier pending), the empty page hides the connection commands and the copy button and points to the action at the top of the page (EN/FR); the top recovery button stays the first visible action (no DOM reorder). The review's latch-only condition is widened to `mode === 'restricted'` because a fence-only hint carries no latch and no button, hence a distinct "wait" sentence.
  - [x] D3 (older than this branch): on a `restricted` → `full` hint the page grants its catalogue credit again (the open-time grant is discarded by the broker while restricted), so the open page receives the catalogue after a recovery without a reload.
  - [x] D4 (UI): a failed site-connection re-read no longer erases values already read (`failure` is set only when no values were ever read); correct commands stay instead of "could not be read".
  - [x] E1: `onBarrierComplete` in `main.ts` refreshes the connection state after the audit record, so a page opened during the predecessor barrier receives a `full` hint when the barrier ends. Test: page opened during the barrier gets a second `conn.state` with `mode: 'full'` and `brokerFencePending: false` in `main-startup.test.ts`.
  - [x] E2: the empty page tests the locked state before the linked state (`empty.ts`), so a lock also wins over "Select a session" and the share command. Test: lock with a connected workstation in `live-shell-ui.test.ts`.
  - [x] E3: the locked sentence names the top button only when `recoveryAvailable` is true, otherwise the waiting sentence (`index.ts` `syncPane`); the latch test frames carry `recoveryAvailable: true`. Test: latch with and without available recovery in `live-shell-ui.test.ts`.
  - [x] Lot gate (D1–D4): `make -f packages/remote/Makefile test-remote ENV=test-remote-empty-page` — 782 tests, 685 pass, 0 fail, 97 skipped; `typecheck-remote` and `lint-remote` both pass (`tsc --noEmit`). Not verified: browser/interop gates (other lane), live preprod behaviour including the owner recovery walkthrough, CI on the pull request. The E1–E3 tests were committed while the cold-workspace flock was held and rely on pull-request CI.

## Main plan (carried by merge, record only) — merged from origin/main d2f57d8b4

# feat(workstation): port the h2a local-workstation runtime into @sentropic/cluster-mesh

## Objective
- [x] Publish `@sentropic/cluster-mesh@0.48.0` carrying the h2a local-workstation runtime as the verbatim port under `packages/cluster-mesh/src/workstation/local/h2a/` (rhanka/h2a `v0.98.13-rc.17`, `0f224e6c4`), behind a typed host-injection API (`INJECTION_MANIFEST`, 20 `registerX` seams, `assertInjected()`) and 248 enumerated deep exports (`scripts/h2a-deep-exports.mjs` is the single writer of that `package.json` block). No production path imports the subtree yet; the h2a thin consumer (rhanka/h2a PR #1255) switches on 24 December. The 0.47.0 memory service is untouched.
- [ ] Publish `@sentropic/cluster-mesh@0.48.1` carrying the post-rc.17 delta to `b47841692` and the R2 security port (rhanka/h2a #1264) under the same port. Open: nothing has run yet.
- [ ] Publish `@sentropic/cluster-mesh@0.48.2` (branch `fix/cluster-mesh-mutation-lock-retry`): conductor seat writes await the mutation lock without blocking the central loop, and four `h2a remote` fixes (P17).

## Lots (P1-P15)
- [x] P1-P6 — verbatim copy of the h2a `runtime/` and `registry/` trees (merged from `origin/port/h2a-p1` … `origin/port/h2a-p6`).
- [x] P7 — leaf/host/vendor modules, self-import rewrites, cold-workspace dependency locks.
- [x] P8/P8b/P8c — stable injection API, host-path seams (`registerHostPaths`), lockfile-guard allowlist for the verbatim npm payload strings.
- [x] P9 (consumer side, rhanka/h2a `feat/thin-h2a-p9`) — registers every seam and calls `assertInjected()` at boot.
- [x] P10 — re-port of the rc.17 delta, enumerated deep exports, CI source-lane staging of `packages/cluster-mesh/scripts`.
- [x] P11 — selected-fixture lock kept at 0.48.0.
- [x] P12 — review corrections F1/F2-wording/F3/F4/F7 and F5 defects D1/D2/D4 (see below); merge of `origin/main` (`fb6b4016f`) keeping 0.48.0.
- [x] P13 — delta-review corrections N1-N5, F2 code, F6 and F5-final defect D5 (see below); version stays 0.48.0 at P13 (0.48.1 in P15).
- [x] P14 — REVIEW-1311-p13 corrections P13-1/3/4/5/6/7 + source-lane test fix (see below).
- [ ] P15 — post-rc.17 port (`v0.98.13-rc.17`..`b47841692`), P14-1 lazy-bridge fix, version 0.48.1; REVIEW-rc18port corrections R1/R3/R4, R2 security port (rhanka/h2a #1264: `h2a_session_open` declared `pid`/`startTime` stripped), D1/D2 records, D3 host-injected shipped-entry digest tables (`registerShippedEntryDigests`, 21st seam; thin host registers its generator-owned current + prior tables, reads refuse without it) and D4 changelog; C1 bridge version read from the injected host (`embeddedPackageVersion` no longer exported from `runtime/mcp-central-descriptor`), C6 stale peer-load exemption removed, E1 unreadable bridge version announced as `unknown`, E2 managed-image worker preload refusal recorded as a known limitation (no code fix in 0.48.1). Runs still open.
- [ ] P16 — mutation lock (0.48.2): `h2a_conductor_grant`, `h2a_conductor_revoke` and `h2a_conductor_claim` take the writer turn asynchronously in `runtime/mcp/handlers.ts` (`withGovernanceTurn`); spec `local-h2a-grant-lock-contention.spec.ts`, red on 0.48.1 (2 of 3) and green after. Targeted specs only; CI not run yet.
  - [x] CI source lane: `local-h2a-grant-lock-contention.spec.ts` skips in the Wolfi container, whose BusyBox flock has neither `--timeout` nor `--no-fork`; it still runs on the Node 22 and 24.15 runner replays, where `CI` turns a missing flock into a failure. The lock is unchanged. CI not run yet.
- [ ] P17 — `h2a remote` (0.48.2), in `runtime/remote-agent/`; one commit and one spec per fix, targeted specs only, CI not run yet:
  - [x] A refused handshake writes its state and `err` code to `link-status.json`; `status` says what the owner must do for `recovery-required` (`local-h2a-remote-handshake-status.spec.ts`, red before 7 of 7).
  - [x] `.runner.lock` is reclaimed when its owner is proven dead on this host, pid reuse included, and never in doubt (`local-h2a-remote-runner-lock-reclaim.spec.ts`, red before 6 of 11). Consumer note: the h2a test `remote-agent-r4-runner-lock.test.js` pins the exact keys of the record and must accept `provenance`.
  - [x] `up` releases the worker's stderr pipe and returns; it never answers `ok` without `linkEstablished` and a `notice` (`local-h2a-remote-up-return.spec.ts`, real processes, red before 6 of 7).
  - [x] The `up` verb says `agentRunning: true` only for a start that gives a pid (same spec, 2 new cases, red before 2 of 2). CI source lane: the remote sandbox leaves the package `tmp/` when the package is under the host's /tmp (`fixtures/remote-agent-sandbox.ts`); the refusal of /tmp is unchanged. CI not run yet.
  - [x] `down` waits for the last status write, signals only between writes, and leaves neither lock nor quarantine (`local-h2a-remote-down-last-write.spec.ts`, real slow worker, red before 3 of 3; the fourth case covers the new lock removal).

## Scope / Guardrails
- [ ] Scope limited to `packages/cluster-mesh/**`, `BRANCH.md`, the lockfiles (`package-lock.json`, `api/package-lock.json`, `scripts/ci/tool-locks.json`, `packages/cluster-mesh/tests/storage/cold-workspace.sh`, packaging fixture), and the explicit exceptions below.
- [ ] Zero Python, no direct npm writes on the host except `npm --ignore-scripts` lock regeneration; `make`-only build/test/lint with `ENV=...` as the LAST argument; never `ENV=dev`; never `make clean-all`.
- [ ] Selective `git add` (never `git add .`), merge-only syncs of `origin/main` (never rebase), no force push, no AI attribution trailer.
- [ ] KNOWN TRAP: the packaging fixture `@sentropic/contracts` `resolved`/`integrity` must stay the registry values (`https://registry.npmjs.org/@sentropic/contracts/-/contracts-0.3.3.tgz`), never the local pack.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**` (includes `THIRD-PARTY-NOTICES.md`, `scripts/h2a-deep-exports.mjs`, the ported `src/workstation/local/h2a/**` tree)
  - `package-lock.json`, `api/package-lock.json` (lockfile churn excepted from any line ceiling)
  - `packages/remote/package.json` (`clusterMeshCandidate` 0.48.1, then 0.48.2 only)
  - `Makefile` (WL-EX1)
  - `.security/ci-lockfile-policy.json` (WL-EX2)
  - `scripts/ci/ci-lockfile-installs.mjs`, `scripts/ci/ci-lockfile-installs.test.mjs`, `scripts/ci/tool-locks.json` (WL-EX3)
  - `package.json` (WL-EX4, root override only)
  - `.github/workflows/ci.yml` (WL-EX5, two staging lines only)
  - Merge-brought from `origin/main` (main's own files, never branch-authored): everything main lands between syncs, recorded as BRCM-EX entries in the exception process below.
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths**:
  - `api/drizzle/*.sql`
- **Exception process** (branch-authored, reviewed in PR #1311):
  - [x] **WL-EX1 `Makefile`** — scoped lint override for the verbatim subtree (`prefer-const`, `no-unused-expressions`, `no-this-alias` off only under `**/src/workstation/local/h2a/**`, rationale + removal condition at the override) and the cluster-mesh package lanes. `lint-artifacts` keeps the base config. (Review F9; removed at the next re-sync.)
  - [x] **WL-EX2 `.security/ci-lockfile-policy.json`** — one expiring exemption (`review_by 2027-06-30`) for the textual unlocked-npm check in 4 exact verbatim-copied product files (k8s bootstrap / self-upgrade payload strings, never CI installs); authoring-ref and workflow checks still apply. Provenance string updated to rc.17 (`0f224e6c4`) in P12 (F7).
  - [x] **WL-EX3 `scripts/ci/**`** — `ci-lockfile-installs.mjs` + its test (the 4-file exemption above, fifth-file refusal proven), `tool-locks.json` (exact tool graph for the new dependencies; P12/F1 drops the never-imported `hono-rate-limiter` as a requested tool — it remains only as the npm-resolved peer of `@hono/mcp`), `locked-tools.mjs` unchanged.
  - [x] **WL-EX4 root `package.json`** — `parse5@8.1.1` override only (no-op pin matching what both locks already resolve; see commit `4777ca3980`).
  - [x] **WL-EX5 `.github/workflows/ci.yml`** — two staging lines only (copy `packages/cluster-mesh/scripts` into the source-lane test tree, needed by `package-surface.spec.ts`); no job, timeout or condition change.
  - [x] **BRCM-EX1 merge `3beefbf3d4` of `origin/main` `fb6b4016fc`** — the 37 files main changed since merge base `f178605ef4`, brought in unmodified except `BRANCH.md` (this branch's plan, F4) and the clean-union `.github/workflows/ci.yml` (WL-EX5): `.github/workflows/ci.yml`, `BRANCH.md`, `apps/joint/image.mk`, `apps/joint/tests/image/fixtures/gate.sh`, `apps/joint/tests/image/fixtures/stack.ts`, `apps/joint/tests/image/fixtures/terminal.ts`, `apps/joint/tests/image/heap.test.ts`, `apps/joint/tests/image/peak.test.ts`, `apps/joint/tests/image/traffic.test.ts`, `packages/pages/docs/mcp.md`, `packages/pages/server/app.ts`, `packages/pages/server/body-admission.ts`, `packages/pages/server/router.ts`, `packages/pages/server/v1/artifact-application.ts`, `packages/pages/server/v1/artifact-routes.ts`, `packages/pages/shell/svelte/src/api.ts`, `packages/pages/tests/artifact-routes.test.ts`, `packages/pages/tests/body-admission.test.ts`, `packages/pages/tests/fixtures/upload-site.ts`, `packages/pages/tests/json-shape-limit.test.ts`, `packages/pages/tests/mcp-oauth.test.ts`, `packages/remote/Makefile`, `packages/remote/deploy/k8s/joint/README.md`, `packages/remote/deploy/k8s/joint/deployment.patch.yaml`, `packages/remote/deploy/k8s/joint/kustomization.yaml`, `packages/remote/deploy/k8s/joint/networkpolicy.patch.yaml`, `packages/remote/deploy/k8s/joint/service.yaml`, `packages/remote/deploy/k8s/overlays/joint-preprod/kustomization.yaml`, `packages/remote/deploy/k8s/overlays/joint-prod/kustomization.yaml`, `packages/remote/equivalence.json`, `packages/remote/scripts/preprod-release.ts`, `packages/remote/scripts/render-activation.sh`, `packages/remote/tests/activation-render.test.ts`, `packages/remote/tests/browser-gate/workstation.ts`, `packages/remote/tests/joint-manifests.test.ts`, `packages/remote/tests/overlay-contract.test.ts`, `scripts/ci/publish-joint-image.test.mjs`.
  - [x] **BRCM-EX2 merge of `origin/main` `fb7e72744c`** — the files main changed since merge base `50be98b279` (#1323, #1324, #1322), brought in unmodified except `BRANCH.md` (this plan first, main's plan carried at the end), `package-lock.json`, `api/package-lock.json` and `packages/cluster-mesh/tests/packaging/fixtures/selected/**`, which keep both versions: artifacts 0.2.36 from main, cluster-mesh 0.48.1 from this branch.

## P12 review corrections (REVIEW-1311 + F5 report)
- [x] F1 — `hono-rate-limiter` removed from `dependencies` (zero imports in the port); cold-workspace tool list and `tool-locks.json` profile updated; root/api/fixture locks regenerated.
- [x] F2 wording — the changelog no longer claims every host edge is injected; the nine direct `@sentropic/h2a-runtime` / `@sentropic/track` loads are named. Routing them through `inject-ports.ts` with a guard test is planned before the 24 December switch.
- [x] F3 — `THIRD-PARTY-NOTICES.md` added and listed in `package.json` `files`, with the verbatim MIT notices of the BPMN bundle closure inlined in `bpmn-port.js` (`bpmn-moddle`, `moddle`, `moddle-xml`, `min-dash`, `saxen`) and the h2a/engram MIT notice for the ported tree. `bpmn-port.js` stays byte-identical to its upstream source.
- [x] F7 — every provenance string now cites `v0.98.13-rc.17 (0f224e6c4)` (`inject-ports.ts`, `scripts/ci/ci-lockfile-installs.mjs`, `.security/ci-lockfile-policy.json`, plus the widened `index.ts` scope note).
- [x] D1 — `runtime/governance/seat-conductor` and `runtime/governance/seat-conductor-run` added to `H2A_DEEP_EXPORT_STEMS` and regenerated (248 deep exports); guard spec `local-h2a-deep-exports.spec.ts` compares the stems against the frozen thin-host imports (`fixtures/thin-h2a-imports.json`, from rhanka/h2a `origin/feat/thin-h2a-p9`).
- [x] D2 — optional `workerPreload` host path (`HostPathsPort` + `FocusBuildManagerOptions`) passed as `node --import <url>` when spawning the Focus build worker, so the fresh worker process registers the seams; real-process spec `local-h2a-focus-worker-preload.spec.ts`.
- [x] D3 — NOT changed, per ruling: the `@sentropic/engram` peer stays `>=0.36.0 <0.37.0` (h2a moves to 0.36.0 on its side).
- [x] D4 — `jose` peer widened to `^5.10.0 || ^6.1.0` (jose 5 keeps working; `auth-hono` and Pages untouched), so a clean h2a install resolves exactly one `cluster-mesh`.

## P13 corrections (REVIEW-1311-delta N1-N5, F2/F6 of REVIEW-1311, D5 of the F5 final)
- [x] N1 — the Focus worker preload now activates from the thin host's existing wiring alone: `hostPathsFromPackageRoot` derives `workerPreload` (`<root>/dist/cm-injections.js`), `assertInjected()` refuses host paths without it, and the default worker entry fails the job loudly (`worker_preload_missing`) instead of spawning a doomed worker. Spec: real `focus-worker` (tsc-emitted from sources) + real injection registry via `registerHostPaths` only, in `local-h2a-focus-worker-preload.spec.ts`.
- [x] N2 — `fixtures/thin-h2a-imports.json` regenerated from rhanka/h2a `1b93d8503` (247 stems; delta is exactly the two seat-conductor stems); the spec pins the count.
- [x] N3 — `THIRD-PARTY-NOTICES.md` version labels aligned with the root lock that resolves the bundle closure (`bpmn-moddle 10.3.1`, `moddle-xml 12.3.2`, `saxen 11.2.0`); changelog deep-path count corrected to 248.
- [x] N4 — BRCM-EX1 above records merge `3beefbf3d4` and its 37 main-brought files; the scope-check result is recorded below.
- [x] N5 — `JOSE_RANGE` re-spelled `>=5.10.0 <7.0.0` so the runtime `gateway/auth` preflight admits the same jose majors as the npm peer (`^5.10.0 || ^6.1.0`); range test covers 5.10/6.1/6.2/6.3 admitted, 5.9/7.0 refused.
- [x] F2 code — every direct `@sentropic/h2a-runtime` / `@sentropic/track` load (the nine edges of F2, ten files) now goes through `inject-ports.ts`: six via `loadH2aRuntime()` (focus publish, canevas pane capture, loop agents, remote-agent catalogue/terminal), human-output via the new `registerHumanOutputLoader` seam, and the three resolution edges (Track package probe, native-terminal op, Focus runtime dependencies) via the new `registerPeerPackageResolver` seam (20 seams total). Guard spec `local-h2a-peer-loads.spec.ts` forbids new direct peer loads outside `inject-ports.ts`.
- [x] F6 — `registryPackageManifestText` loads on registration (a primitive export cannot trap its own read): any read after `registerHostPaths` returns the exact file bytes in either wiring order; spec `local-h2a-registry-manifest.spec.ts` covers text-before-manifest in both orders.
- [x] D5 — provider evidence is synchronous again in `createMcpServer` via the new `registerProviderEvidence` (already-loaded module); a loader-only registration fills in late and now says so on the diagnostic stream. Spec `local-h2a-provider-evidence.spec.ts` opens AND claims (`h2a_session_open` → `h2a_conductor_claim`) in the same tick as server creation against a real git workspace/presence/journal: the claim lands (`claimedBy` set), while the loader-only control's claim is refused `attachment-provider-unverified`. h2a's F5 suites remain the packaged-dist acceptance.
- [x] Timing hunt (`HUNT-1311-timing`, FIN: GO WITH CORRECTIONS) — T1 (= D5, plus: no async load failure stays silent), T2 (= N1), T5 (= F6, plus: `bridge-lock`/`cli-registry` read the Track manifest through the strict `getTrackRegistryManifest()`), T6 (= F2 code) as above; T3 blocking — `currentCliVersion()` never returns a foreign package's version (name-matched walk deepened to 12, foreign fallback dropped) and `runBootUpgrade` treats `0.0.0` as `version_unknown` with no H4 pass, proven with the real detached `boot-worker.js` in a fixture thin layout (`local-h2a-upgrade-version.spec.ts`); small ones in this push — T4 (`createMcpServer` refuses a Track surface frozen empty at import), T7 (served version read at first use; unregistered focus kit refuses by name, worker result emission keeps the build outcome primary), T8c (package-name check in the runner entry walk), T8f (physical-prefix fallback prefers the registered package root), T11 (reset/snapshot caveat documented). Deferred per the hunt's conductor reading: T8 a/b/d/e/g, T9, T10 (before the first post-switch h2a release).

## P14 corrections (REVIEW-1311-p13 P13-1/3/4/5/6/7 + source-lane test fix)
- [x] Source lane — `validate-cluster-mesh (source)` staged test tree now installs `toml-eslint-parser@0.10.1` (declared dependency, imported via `registry/codex-toml.ts`): both `locked-tools.mjs` lines in `.github/workflows/ci.yml` plus the matching `scripts/ci/tool-locks.json` profile; no shipped file changes for this item.
- [x] P13-1 — `resolveH4ManagedRoot` derives `<prefix>/h2a-managed/<uid>` from the registered host root (`tryGetH2aPackageRoot()`) when the worker-path regexes miss (the boot worker now runs from cluster-mesh's dist in npm installs); auto-mode spec in `local-h2a-upgrade-version.spec.ts` (npm-prefix fixture, real `installation.json` via `publishState`, no `H2A_MANAGED_ROOT` override) proves the pass reaches the managed store instead of `managed_installation_absent`.
- [x] P13-3 — `nativeTerminalOpPath()` never memoises a miss while `registerPeerPackageResolver` is unregistered; call-before/call-after case in `local-h2a-peer-loads.spec.ts`.
- [x] P13-4 — `V2_FLAG_VERB` computed inside `parseVerb` from the live `V2_KEYS` (case in `local-h2a-timing-hunt.spec.ts`); `trackReadNames` rebuilt while empty in `shim-bridge.js`.
- [x] P13-5 — `version_unknown` is quiet in `describeBootUpgrade` (auto mode).
- [x] P13-6 — comment only: pre-registration `registryPackageManifestText` reads yield `""`; loud reads go through `registryPackageManifest`.
- [x] P13-7 — changelog sentence qualified to production paths (caller-supplied test seams excluded).

## Planned before the 24 December switch (not in this push)
- [ ] F5 — run the h2a suite through the thin consumer against the 0.48.1 candidate; port the store/MCP/manifest suites here.

## Scope check
- [x] `make scope-check ENV=test-ci-br80-source` at P13 commit time (2026-12-22): **PASS C2 (sentropic)** over the staged+unstaged P13 file set vs this file's allowed paths and WL-EX1..5 / BRCM-EX1.

## Main plan (carried by merge, record only) — Feature: Follow-ups of the shared process, artifacts 0.2.36 and the terminal event of a turn (`feat/pages-line-followups`)

## Main plan — Objective
- [ ] Bound the memory of the requests that wait beside a large upload, stop a comment from failing for a moment of load, and answer clearly when a path is already staged.
- [ ] Bring #1324 and #1322 in, so that CI runs once: the terminal event of a session turn reaches every reader, and `@sentropic/artifacts` 0.2.36 keeps file content as bytes.

## Main plan — Scope / Guardrails
- [x] Branch created from `fb6b4016f` (main after #1321); isolated clone `tmp/clones/pages-upload-limit`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 `ENV=test-pages-upload-limit` last. One heavy run at a time, through the shared queue.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.
- [x] The owner approved the merge of #1323, #1324 and #1322. The conductor merges.

## Main plan — Branch Scope Boundaries (MANDATORY)
- Allowed Paths:
  - `BRANCH.md`, `packages/pages/docs/mcp.md`
  - `packages/pages/server/{body-admission.ts,router.ts,app.ts}`, `packages/pages/server/v1/artifact-routes.ts`
  - `packages/pages/tests/{body-admission,artifact-routes,comments-listings}.test.ts`, `packages/pages/tests/fixtures/upload-site.ts`
  - `apps/joint/tests/image/peak.test.ts`, `apps/joint/tests/image/fixtures/stack.ts`
  - By merge, never edited here: the files of #1324 (`api/src/services/chat/session-turn-host.ts`, `api/tests/api/session-turn-stream-end.test.ts`)
  - By merge, never edited here: the files of #1322 (`packages/artifacts/**`, both locks, `api/src/services/mcp/cluster-registry.ts` and three API tests, `packages/cluster-mesh/tests/packaging/{artifacts-tuple.spec.ts,fixtures/selected/**}`)
  - By merge, never edited here: everything of `origin/main` `50be98b27` (#1311, cluster-mesh 0.48.0)
- Forbidden Paths: every other path, including `Makefile`, `docker-compose*.yml` and `.cursor/rules/**`. Files that come by merge are never edited here.
- Conditional Paths (`BRPLF-EXn` required): `packages/pages/shell/svelte/src/reader-comments.ts`.
- **Exception process**:
  - [x] `BRPLF-EX1` (approved by the conductor): `packages/pages/shell/svelte/src/reader-comments.ts`, the page sends a refused comment request again.
    - Rationale: PostgreSQL ends a transaction of the comments that stays idle for 1 s, which a large upload can cause. The person had to post again, or saw "Comments are unavailable" after a comment that was recorded.
    - Impact: this file no longer equals the production copy (`sentropic-apps` `280d4632a`). A later synchronisation must keep this change.
    - Rollback: revert the commit.

## Main plan — Feedback Loop
- [x] `BRPLF-FL1` — `clarification`: 32 waiting requests of 0.5 MiB, made of small JSON objects, ended Pages beside the largest text (388 MB of heap, guard at 384 MB). #1321 has this defect. The line now holds 4 MiB of JSON at most, 1 MiB for one account.
  - Peak test on a loaded workstation. Without this bound, the load above ends Pages (385 MB of heap). With it, four runs pass: 960, 958, 873 and 960 MiB resident, for a limit of 1088.
- [x] `BRPLF-FL2` — `clarification`: `validate-joint` failed on main (run 51002513520) with a 503 on a comment. PostgreSQL had ended two transactions idle for more than 1 s (`25P03`). The test sent refused writes again, but not the reading that follows.
  - The final check of the comments, after the uploads, still has a single try. No time limit changes, and the 1 s limit of the transactions stays.
- [ ] `BRPLF-FL3` — `attention`: the canonical comments router answers `incomplete` for every error it does not know, not only for the database. The page also sends these again, three tries at most.
- [ ] `BRPLF-FL4` — `deferred`, outside this lot: requests of 1 MiB at most that never read stored files do not wait, and nothing bounds how many are handled at once. This was so before #1321.
  - Estimate by calculation, not measured: 10 to 12 MB of heap for one JSON of 50,000 small objects, so 30 to 35 of them held at the same instant would reach the guard at 384 MB. The closest measure is `BRPLF-FL1`: 32 of them in the line, beside the largest text, ended Pages.
- [ ] `BRPLF-FL5` — `attention`: the commit route of the upload page answered 500 for a path already staged, and now 409 `path_already_staged`. The upload page of 0.2.36 asks for another path on that code, so this change must be released with 0.2.36 or before it.
  - `artifacts_commit_upload` does not change here: 422 `verification_failed`, with the wrong reason `size/digest/MIME mismatch`. From artifacts 0.2.36 on it has `details.variant` `path_already_staged`.
- [x] `BRPLF-FL7` — `clarification`: the comment form blocks a second send while the first one runs. `CommentComposer.svelte` of `@sentropic/design-system-svelte` 0.73.0, the installed version: `submitBody` sets `internalSubmitting` before any `await` and returns at once while it is set; the text, both buttons and the keyboard shortcut are blocked.
- [x] `BRPLF-FL8` — `clarification`: a connection lost after the comment was recorded made a duplicate when the person posted again. A draft now keeps its ids until a definitive answer. Seen red on PostgreSQL first. A page reload loses these ids, and the draft with them.
- [ ] `BRPLF-FL6` — `attention`: with artifacts 0.2.34, Pages stays without an answer for 1159 ms at most during an upload at the limit (four runs on a workstation), and 1212 ms at most beside a full line (three runs). PostgreSQL ends an idle transaction of the comments after 1 s. To compare with 0.2.36.
- [x] `BRPLF-FL9` — `clarification`: three merge commits, `origin/main` `50be98b27`, #1324 `164f5ae26` and #1322 `1e817ea34`. Only `BRANCH.md` was in conflict. The locks and the packaging fixture merged by themselves and keep both versions: artifacts 0.2.36, cluster-mesh 0.48.0.
- [ ] `BRPLF-FL10` — `deferred`: Pages still installs artifacts 0.2.34 and cluster-mesh 0.45.0 from the registry, so it gains nothing from 0.2.36 yet. A later pull request takes 0.2.36 once it is published: `packages/pages/package.json`, the root lock and the version pinned by `tests/artifacts-host.test.ts`. It then measures the limits and the silence of Pages again (`BRPLF-FL6`).

## Main plan — AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Main plan — Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: three reviewed pull requests, one test cycle.

## Main plan — UAT Management (in orchestration context)
- No UAT on this branch. The owner checks preprod after the joint image is deployed.

## Main plan — Plan / Todo (lot-based)
- [x] Lot 0 — Baseline & constraints
  - [x] Read the review of #1321, its four minor points, and declare scope and exceptions.

- [x] Lot 1 — The waiting line (#1323)
  - [x] A request whose client has just left never gets the place.
  - [x] The line is bounded by the JSON that it holds (`BRPLF-FL1`).
  - [x] The 413 says that text and other files are counted together.
  - [x] The tests wait for the request to be in line, instead of 50 ms.
  - [x] Peak test on the image: the line full in number, then in weight, with the load that ended Pages.
  - [x] Lot gate:
    - [x] `make test-pages SCOPE="tests/body-admission.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [x] `make -f apps/joint/Makefile peak-joint-image API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [x] Lot 2 — Clear answers (#1323)
  - [x] 409 `path_already_staged`, seen red (500) on PostgreSQL first.
  - [x] The page sends a refused comment request again: same key, three tries at most, only for the two answers of the comments storage.
  - [x] Against PostgreSQL: one comment, whether the first try was recorded or not; an error after three tries.
  - [x] Lot gate:
    - [x] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/comments-listings.test.ts tests/artifact-routes.test.ts" PAGES_TEST_APPARMOR=unconfined API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [x] Lot 3 — Terminal event of a session turn (#1324)
  - [x] The end of a turn is delivered to every reader; `api/tests/api/session-turn-stream-end.test.ts` was red first.
  - [x] Merged unchanged from its reviewed head.

- [x] Lot 4 — `@sentropic/artifacts` 0.2.36 (#1322)
  - [x] Content stays bytes from the validation to the storage, with the same command hash and the same refusals.
  - [x] Merged unchanged from its reviewed head; versions, locks and the packaging fixture checked line by line against both sides.

- [ ] Lot 5 — Final validation
  - [x] `make typecheck-pages lint-pages API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
  - [x] Full Pages suite with PostgreSQL before the three merges: 400 passed, 2 expected skips.
  - [x] After the three merges, on the workstation: root install, types of Pages, joint, artifacts and API, full Pages suite with PostgreSQL (400 passed, 2 expected skips), five API files (49 tests), `postgres-uploads` of artifacts.
  - [ ] In CI only: the whole artifacts and API suites, cluster-mesh with its packaging fixture, the joint image and its peak.
  - [ ] CI green, with the peak step of `validate-joint`.
