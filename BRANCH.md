# Feature: Monitor subscription accounts in cluster-mesh

## Objective
- [x] Keep per-account usage and reset times for Codex, agy, Muse, Claude and Vibe, available to the workstation CLI and local MCP.

## Scope / Guardrails
- [x] Work in `tmp/remote-attach` on `feat/account-monitor`.
- [x] Use synthetic data in CI and perform local syntax checks only. Provider qualification takes place on the workstation.
- [x] Monitor declared subscription accounts. Exclude Remote, background collection, credential handling and switching.
- [x] Keep `ENV` last in make commands and write code and Markdown in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/workstation/seat-usage/**`
  - `packages/cluster-mesh/src/workstation/cli.ts`
  - `packages/cluster-mesh/src/workstation/local/cli.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/mcp.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/server.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/tools.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp-central-descriptor.js`
  - `packages/cluster-mesh/tests/workstation/seat-*.spec.ts`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json`
  - `packages/remote/package.json`
  - `package-lock.json`
  - `api/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Declare an exception with reason, impact and rollback in Feedback Loop before editing a conditional path.

## Feedback Loop
- [x] Defect cause: `isMp4` / `isAvif` look for `ftyp` at byte 0 and read the brand at byte 8, so a real file (size at 0-3, `ftyp` at 4-7, brand at 8-11) never matches; the brand regex is also case-sensitive, refusing `M4A ` / `M4V `.
- [x] The `video/mp4` / `image/avif` entries in `MAGIC_BYTES` repeat the byte-0 assumption; `validateFileBytes` already branches to `isMp4` / `isAvif` before that table, so the wrong entries are dropped rather than kept as a second, divergent rule.
- [x] Publication pattern (commit `f99245c0d5`, 0.2.39): bump `package.json`, `ARTIFACTS_PROVIDER_VERSION`, `CHANGELOG`, workspace lock entries, `APP_P1_MANIFEST_DIGEST` and its pins, selected fixture version + resolved URL with the integrity line dropped until the archive is published; commit `8ad2d90ffb` then re-pinned the verified integrity. Same pattern here, minus `packages/pages`.
- [x] 0.2.40 APP-P1 digest computed, not guessed: from the published 0.2.39 tarball (sha512 verified against the registry and the selected fixture), reproducing both historical digests (0.2.39 `ab0be04f…`, 0.2.38 `076a1e91…`) with an independent canonical-JSON replica and with the `mcp-platform` library function; 0.2.40 digest `c569a8ea…`. Tool definitions are unchanged, so only the version moves.
- [x] No integrity value is invented: 0.2.40 is not on the registry yet (latest is 0.2.39), so the selected fixture drops its integrity line pre-publication, exactly as `f99245c0d5` did; re-pinning the published archive is a follow-up after publication.

## AI Flaky tests
- [x] Tests use deterministic reports and clocks.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — one capability and one CI cycle.
- [ ] **Multi-branch**

## UAT Management (in orchestration context)
- [ ] Qualify the exact candidate with declared accounts on the workstation.

## Plan / Todo (lot-based)
- [ ] **Independent review corrections**
  - [x] Resolve guarded readings and support manual observations across tools.
  - [x] Harden native collectors against unrecognized, partial and unreadable reports.
  - [x] Show readability failures and preserve last readings.
  - [x] Expose the read grant in h2a MCP.
  - [x] Cover attribution, manual recovery, clocks and per-tool locking with synthetic reports.
  - [x] Add fake-program coverage and a 200-file Codex tree.
  - [x] Keep new Codex events fenced by each declaration while accepting the held event explicitly.
  - [x] Ignore symlinked Codex journals and avoid opening older unrelated files.
  - [x] Address the second review's five corrections and strengthen its four regression cases.
  - [x] Route accounts from the workstation entry point, assert the active Claude row on the fixed clock, and gate the stdio test on its MCP dependencies.
  - [ ] Verify draft PR CI.
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch mechanically and confirm 0.58.0 is available.
- [x] **Lots 1 and 2 — Inventory, collectors and attribution**
  - [x] Register, declare, rename and forget accounts. Persist private readings and derive freshness.
  - [x] Cover Codex replay, agy pools, Muse countdowns, concurrent changes and reset transitions.
  - [ ] Verify CLI text and JSON against the workstation reports.
- [x] **Lot 3 — Claude and Vibe**
  - [x] Collect the bounded Claude report and record typed Vibe observations.
  - [x] Cover retry, partial resets and manual observations.
- [x] **Lot 5 — Local MCP**
  - [x] Expose the projected snapshot with a revocable read grant over stdio.
  - [x] Cover tool list, invocation, grant refusal, projection and invalid arguments.
- [ ] **Final validation**
  - [x] Verify changed files with Node syntax checks and scope-check.
  - [ ] Open one draft PR and inspect GitHub CI.
