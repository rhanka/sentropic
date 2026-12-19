# feat(artifacts): local git.live authority and atomic publication (git.live G1, CMF-3R)

## Objective
- [x] Carry PR #1227 (git.live G1, CMF-3R: local git.live authority and atomic publication) onto current main (`dbfe8c4e`), preserving M3 pinned publication and bumping `@sentropic/artifacts` to `0.2.34` with refreshed consumer pins and locks.

## Scope / Guardrails
- [x] Limit changes to `@sentropic/artifacts`, the API artifacts/live host and MCP registry consumer pins, the `cluster-mesh` selected packaging fixture, lockfiles, and `BRANCH.md`.
- [x] Keep `api/src/app.ts` unwired for `gitLive` so #1025 remains effective in production.
- [x] Use synthetic data only; no client names anywhere.
- [x] Run all builds, locks, typechecks, lint, and tests via `make` targets with `ENV=g1-git-live` last.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/artifacts/src/**`
  - `packages/artifacts/tests/**`
  - `packages/artifacts/package.json`
  - `packages/artifacts/CHANGELOG.md`
  - `api/src/services/artifacts/**`
  - `api/src/services/mcp/cluster-registry.ts`
  - `api/tests/api/artifacts-live-local-authority.test.ts`
  - `api/tests/api/artifacts-live-local-publication.test.ts`
  - `api/tests/api/artifacts-live-local-recovery.test.ts`
  - `api/tests/api/app-mcp-installed.test.ts`
  - `api/tests/api/app-mcp-registry.test.ts`
  - `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - `api/tests/utils/git-live-local-fixture.ts`
  - `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `package-lock.json`
  - `api/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/src/app.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] No forbidden or conditional paths touched; no `BRxx-EXn` exception required.

## Feedback Loop
- [x] Old PR #1227 CI failure `enforce-package-bump` resolved by bumping `@sentropic/artifacts` from `0.2.33` to `0.2.34` (stays in `0.2.x` for `cluster-mesh` peer `>=0.2.0 <0.3.0`) and refreshing all consumer pins (`APP_P1_MANIFEST_DIGEST`, `selected` fixture lock, root and API locks).
- [x] Old PR #1227 CI failures `security-container-api-tool` and `security-container` (Go stdlib `v1.26.10` CVEs `CVE-2026-97044/97047/97048/97049/97053`) were unrelated to G1 and already resolved on `main` by `2ff5584d`.
- [x] After #1271 took `@sentropic/artifacts` 0.2.34 on main: merged `origin/main` (no rebase, no force-push) and moved this lot to `0.2.35` (package, `ARTIFACTS_PROVIDER_VERSION`, `APP_P1_MANIFEST_DIGEST`, version tests, root and API locks via `make lock-root` / `make lock-api`, selected fixture). The tuple integrity is the sha512 of the CI `package-candidates` archive `sentropic-artifacts-0.2.35.tgz`, cross-checked with the job sha256 line. No make target computes `APP_P1_MANIFEST_DIGEST`; its value (`a8e1213c…`) is `computeManifestDigest(createArtifactsManifest(...))` on the production construction path (`compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE)`, scope `mcp:tools:invoke`), run in a Node container against the CI candidate archives artifacts 0.2.35 and cluster-mesh 0.31.4; the same computation with the version set back to 0.2.34 reproduces the previous pin `45992082…` (control). The superseded-version assertion now restores 0.2.34.
- [x] Commit-size waiver: 9 commits carried faithfully from PR #1227 exceed 150 lines (386, 379, 367, 665, 403, 222, 156, 159, 150); they are non-generated and kept as reviewed in #1227 rather than re-split.
- [x] Open rulings carried from PR #1227: Amendment 2 co-signature status (`unknown`); freeze of `LocalExecutor`, `LocalCompletionPort`, `LocalCompletionClaims`, `IsolateProvenance`; scheduling of `gitLive.recover()` / `gitLive.idle()`; inclusion of `0014_live_drafts_pending.sql` in `artifactMigrationAssets`.

## AI Flaky tests
- [x] Deterministic local Postgres/MinIO and unit vectors only; no AI provider tests in this lot.

## Orchestration Mode (AI-selected)
- [x] Mono-branch + cherry-pick on `feat/git-live-g1-local-authority` (`ENV=g1-git-live`).

## UAT Management (in orchestration context)
- [x] Backend and package lot only; no interactive UI changes.

## Plan / Todo (lot-based)
- [x] Carry all 18 commits from `c896a1d159..origin/g1-old` via `git cherry-pick -x`, resolving `packages/artifacts/CHANGELOG.md` and verifying M3 pinned publication + `PublicationParticipant` compatibility in `packages/artifacts/src/server/publication.ts`.
- [x] Bump `@sentropic/artifacts` to `0.2.34` (now `0.2.35`, see Feedback Loop), update `ARTIFACTS_PROVIDER_VERSION`, `CHANGELOG.md`, `APP_P1_MANIFEST_DIGEST`, root and API lockfiles via `make lock-root` / `make lock-api`, and `cluster-mesh` selected fixture via `make pack-candidate-siblings` + `refresh-lazy-package-lock`.
- [x] Run `@sentropic/artifacts` gates: `typecheck-artifacts`, `lint-artifacts`, `test-artifacts`, `test-artifacts-integration`, `pack-artifacts`, `probe-artifacts-packed-consumer`.
- [x] Run API gates: `typecheck-api`, `lint-api`, local git.live suites (`artifacts-live-local-authority.test.ts`, `artifacts-live-local-publication.test.ts`, `artifacts-live-local-recovery.test.ts` including named RED `cmf3r_local_git_live_edit_commit_publish_without_remote_builder`), MCP registry/consumer pin suites (`app-mcp-registry.test.ts`, `app-mcp-installed.test.ts`, `mcp-workspaces-list-dispatch.test.ts`), and existing artifact host suites.
- [x] Verify `make scope-check` against `main` and write `.tmp/REPORT-g1.md`.
