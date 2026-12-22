# feat(workstation): port the h2a local-workstation runtime into @sentropic/cluster-mesh

## Objective
- [x] Publish `@sentropic/cluster-mesh@0.48.0` carrying the h2a local-workstation runtime as the verbatim port under `packages/cluster-mesh/src/workstation/local/h2a/` (rhanka/h2a `v0.98.13-rc.17`, `0f224e6c4`), behind a typed host-injection API (`INJECTION_MANIFEST`, 20 `registerX` seams, `assertInjected()`) and 248 enumerated deep exports (`scripts/h2a-deep-exports.mjs` is the single writer of that `package.json` block). No production path imports the subtree yet; the h2a thin consumer (rhanka/h2a PR #1255) switches on 24 December. The 0.47.0 memory service is untouched.
- [ ] Publish `@sentropic/cluster-mesh@0.48.1` carrying the post-rc.17 delta to `b47841692` and the R2 security port (rhanka/h2a #1264) under the same port. Open: nothing has run yet.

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
  - `packages/remote/package.json` (`clusterMeshCandidate` 0.48.1 only)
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
