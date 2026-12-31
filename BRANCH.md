# Fix: artifacts refuses every real mp4 and avif file

## Objective
- [x] `isMp4` / `isAvif` and the `video/mp4` / `image/avif` magic entries accept a real ISO-BMFF header: 4-byte box size, `ftyp` at byte 4, major brand at byte 8, brands accepted whatever their case (`M4A `, `M4V `).
- [x] `@sentropic/artifacts` moves 0.2.39 -> 0.2.40 with its consumers aligned exactly as in the earlier 0.2.39 publication, no integrity value invented.

## Scope / Guardrails
- [x] Work in worktree `tmp/comment-follow` on `fix/artifacts-mp4-magic` based on `origin/main`; leave the untracked `packages/pages/.shots/` alone.
- [x] No docker, npx, build or test on this machine: GitHub runs them. No disk-heavy step.
- [x] Do NOT touch `packages/pages` (a later change keeps it on artifacts 0.2.38).
- [x] Commits via `make commit`, selective staging only, no AI attribution trailer; `make scope-check` before every commit.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/src/server/mime.ts`
  - [x] `packages/artifacts/tests/files-parity-lot2.test.ts`
  - [x] `packages/artifacts/tests/content-mime-map.test.ts`
  - [x] `packages/artifacts/package.json`
  - [x] `packages/artifacts/CHANGELOG.md`
  - [x] `packages/artifacts/src/mcp-core.ts`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `api/src/services/mcp/cluster-registry.ts`
  - [x] `api/tests/api/app-mcp-registry.test.ts`
  - [x] `api/tests/api/app-mcp-installed.test.ts`
  - [x] `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - [x] `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`
  - [x] `packages/pages/**` (including untracked `packages/pages/.shots/`)
  - [x] `ui/package-lock.json`, `tools/memory-mcp-l5/artifacts/lock-snapshots/**`, `spec/**`
- [x] **Conditional Paths**:
  - [x] None.

## Feedback Loop
- [x] Defect cause: `isMp4` / `isAvif` look for `ftyp` at byte 0 and read the brand at byte 8, so a real file (size at 0-3, `ftyp` at 4-7, brand at 8-11) never matches; the brand regex is also case-sensitive, refusing `M4A ` / `M4V `.
- [x] The `video/mp4` / `image/avif` entries in `MAGIC_BYTES` repeat the byte-0 assumption; `validateFileBytes` already branches to `isMp4` / `isAvif` before that table, so the wrong entries are dropped rather than kept as a second, divergent rule.
- [x] Publication pattern (commit `f99245c0d5`, 0.2.39): bump `package.json`, `ARTIFACTS_PROVIDER_VERSION`, `CHANGELOG`, workspace lock entries, `APP_P1_MANIFEST_DIGEST` and its pins, selected fixture version + resolved URL with the integrity line dropped until the archive is published; commit `8ad2d90ffb` then re-pinned the verified integrity. Same pattern here, minus `packages/pages`.
- [x] 0.2.40 APP-P1 digest computed, not guessed: from the published 0.2.39 tarball (sha512 verified against the registry and the selected fixture), reproducing both historical digests (0.2.39 `ab0be04f…`, 0.2.38 `076a1e91…`) with an independent canonical-JSON replica and with the `mcp-platform` library function; 0.2.40 digest `c569a8ea…`. Tool definitions are unchanged, so only the version moves.
- [x] No integrity value is invented: 0.2.40 is not on the registry yet (latest is 0.2.39), so the selected fixture drops its integrity line pre-publication, exactly as `f99245c0d5` did; re-pinning the published archive is a follow-up after publication.

## AI Flaky tests
- [x] Deterministic byte fixtures only; no AI provider involved.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — single branch, one fix, GitHub CI as the only test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Real ISO-BMFF magic in `mime.ts` + real-header tests**
  - [x] `isMp4` / `isAvif`: `ftyp` at byte 4, brand at byte 8, brand lower-cased before matching; drop the byte-0 `MAGIC_BYTES` entries for `video/mp4` / `image/avif`.
  - [x] Fix `mp4Bytes` in `packages/artifacts/tests/files-parity-lot2.test.ts` to a real header (box size, `ftyp`, `isom`).
  - [x] Add real-header tests in `packages/artifacts/tests/content-mime-map.test.ts`: accepted mp4 `isom`, `M4A `, `M4V ` and avif; refused `ftyp` at byte 0 and unknown brand.
- [x] **Lot 2 — Publish 0.2.40 and align consumers (0.2.39 pattern, pages excluded)**
  - [x] `packages/artifacts/package.json` 0.2.39 -> 0.2.40, `CHANGELOG.md` entry, `ARTIFACTS_PROVIDER_VERSION` in `src/mcp-core.ts`.
  - [x] Workspace lock entries in `package-lock.json` and `api/package-lock.json`.
  - [x] `APP_P1_MANIFEST_DIGEST` -> `c569a8ea…` in `api/src/services/mcp/cluster-registry.ts` and its three test pins.
  - [x] Selected fixture (`package.json` + lock version/resolved, integrity line dropped) and `artifacts-tuple.spec.ts` (integrity expectation dropped until publication).
- [x] **Lot 3 — Scope, commits, push, draft PR**
  - [x] `make scope-check` before every commit; selective `git add`; `make commit` only.
  - [x] Push `fix/artifacts-mp4-magic`; open a DRAFT PR with no label; GitHub runs build and tests.
