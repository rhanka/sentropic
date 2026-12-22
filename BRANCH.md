# feat(workstation): port the h2a local-workstation runtime into @sentropic/cluster-mesh

## Objective
- [x] Publish `@sentropic/cluster-mesh@0.48.0` carrying the h2a local-workstation runtime as the verbatim port under `packages/cluster-mesh/src/workstation/local/h2a/` (rhanka/h2a `v0.98.13-rc.17`, `0f224e6c4`), behind a typed host-injection API (`INJECTION_MANIFEST`, 18 `registerX` seams, `assertInjected()`) and 248 enumerated deep exports (`scripts/h2a-deep-exports.mjs` is the single writer of that `package.json` block). No production path imports the subtree yet; the h2a thin consumer (rhanka/h2a PR #1255) switches on 24 December. The 0.47.0 memory service is untouched.

## Lots (P1-P12)
- [x] P1-P6 — verbatim copy of the h2a `runtime/` and `registry/` trees (merged from `origin/port/h2a-p1` … `origin/port/h2a-p6`).
- [x] P7 — leaf/host/vendor modules, self-import rewrites, cold-workspace dependency locks.
- [x] P8/P8b/P8c — stable injection API, host-path seams (`registerHostPaths`), lockfile-guard allowlist for the verbatim npm payload strings.
- [x] P9 (consumer side, rhanka/h2a `feat/thin-h2a-p9`) — registers every seam and calls `assertInjected()` at boot.
- [x] P10 — re-port of the rc.17 delta, enumerated deep exports, CI source-lane staging of `packages/cluster-mesh/scripts`.
- [x] P11 — selected-fixture lock kept at 0.48.0.
- [x] P12 — review corrections F1/F2-wording/F3/F4/F7 and F5 defects D1/D2/D4 (see below); merge of `origin/main` (`fb6b4016f`) keeping 0.48.0.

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
  - `packages/remote/package.json` (`clusterMeshCandidate` 0.48.0 only)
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

## P12 review corrections (REVIEW-1311 + F5 report)
- [x] F1 — `hono-rate-limiter` removed from `dependencies` (zero imports in the port); cold-workspace tool list and `tool-locks.json` profile updated; root/api/fixture locks regenerated.
- [x] F2 wording — the changelog no longer claims every host edge is injected; the nine direct `@sentropic/h2a-runtime` / `@sentropic/track` loads are named. Routing them through `inject-ports.ts` with a guard test is planned before the 24 December switch.
- [x] F3 — `THIRD-PARTY-NOTICES.md` added and listed in `package.json` `files`, with the verbatim MIT notices of the BPMN bundle closure inlined in `bpmn-port.js` (`bpmn-moddle`, `moddle`, `moddle-xml`, `min-dash`, `saxen`) and the h2a/engram MIT notice for the ported tree. `bpmn-port.js` stays byte-identical to its upstream source.
- [x] F7 — every provenance string now cites `v0.98.13-rc.17 (0f224e6c4)` (`inject-ports.ts`, `scripts/ci/ci-lockfile-installs.mjs`, `.security/ci-lockfile-policy.json`, plus the widened `index.ts` scope note).
- [x] D1 — `runtime/governance/seat-conductor` and `runtime/governance/seat-conductor-run` added to `H2A_DEEP_EXPORT_STEMS` and regenerated (248 deep exports); guard spec `local-h2a-deep-exports.spec.ts` compares the stems against the frozen thin-host imports (`fixtures/thin-h2a-imports.json`, from rhanka/h2a `origin/feat/thin-h2a-p9`).
- [x] D2 — optional `workerPreload` host path (`HostPathsPort` + `FocusBuildManagerOptions`) passed as `node --import <url>` when spawning the Focus build worker, so the fresh worker process registers the seams; real-process spec `local-h2a-focus-worker-preload.spec.ts`.
- [x] D3 — NOT changed, per ruling: the `@sentropic/engram` peer stays `>=0.36.0 <0.37.0` (h2a moves to 0.36.0 on its side).
- [x] D4 — `jose` peer widened to `^5.10.0 || ^6.1.0` (jose 5 keeps working; `auth-hono` and Pages untouched), so a clean h2a install resolves exactly one `cluster-mesh`.

## Planned before the 24 December switch (not in this push)
- [ ] F2 code — route the nine direct `@sentropic/h2a-runtime` / `@sentropic/track` loads through `inject-ports.ts` seams, plus the specifier guard test.
- [ ] F5 — run the h2a suite through the thin consumer against the 0.48.0 candidate; port the store/MCP/manifest suites here.
- [ ] F6 — `registryPackageManifestText` loads on read (no pre-access `""`), with a text-before-manifest unit test.

## Scope check
- [x] `make scope-check` — run at P12 commit time; see the P12 report for the recorded result.
