# Feature: Publish tested Remote candidate image to GHCR on main

## Objective
- [ ] Publish the exact tested Node 26 `packages/remote` candidate image (same archive and config digest, no rebuild) to `ghcr.io/rhanka/sentropic-remote:<main-sha>` on pushes to `main` only, verify immutability and anonymous public pullability, and record `configDigest`, `archiveDigest`, and pushed manifest `digest` in `release-receipts`.

## Scope / Guardrails
- [ ] Mirror `publish-api-image` / `publish-ui-image`: `make ci-save-image` / `make ci-load-image`, `make docker-login`, `publicImage`, `assertConfig`, and immutable tag collision refusal.
- [ ] Keep `.github/workflows/ci.yml` edits around `release-receipts` minimal to stay conflict-friendly with `ci/release-receipt-tag`.
- [ ] Keep `.github/workflows/remote-candidate.yml`, `packages/remote/**`, and root `Makefile` untouched.
- [ ] All commands via `make` targets with `ENV` last; never `ENV=dev`; zero Python; atomic commits <= 150 lines; no attribution trailers.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.github/workflows/ci.yml` (via `BRRP-EX1`)
  - `scripts/ci/image-receipt.mjs` (via `BRRP-EX2`)
  - `scripts/ci/public-image.mjs` (via `BRRP-EX2`)
  - `scripts/ci/publish-remote-image.mjs` (via `BRRP-EX2`)
  - `scripts/ci/publish-remote-image.test.mjs` (via `BRRP-EX2`)
  - `scripts/ci/release-receipt.mjs` (via `BRRP-EX2`)
  - `scripts/ci/release-receipt.test.mjs` (via `BRRP-EX2`)
  - `scripts/ci/ci-dag.test.mjs` (via `BRRP-EX2`)
  - `scripts/ci/ci-static.mk` (via `BRRP-EX2`)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `scripts/ci/**`
- **Exception process**:
  - [x] `BRRP-EX1` (`.github/workflows/ci.yml`): rationale = save/upload the tested Remote candidate inside `validate-remote` on main pushes, add main-only `publish-remote-image` job, and wire its outputs into `release-receipts`, `ci-capacity-receipts`, and `delete-transport-artifacts`. Impact = main-only push triggers one additional GHCR image publish when `remote` or `global` changes; PRs never publish. Rollback = revert the `ci.yml` commit.
  - [x] `BRRP-EX2` (`scripts/ci/**`): rationale = extend `image-receipt.mjs` and `public-image.mjs` for `remote`, add `publish-remote-image.mjs` (immutable main-sha push + anonymous pull verification), extend `release-receipt.mjs` with `configDigest`/`archiveDigest`/`digest`, and add static/unit tests in `publish-remote-image.test.mjs`, `release-receipt.test.mjs`, `ci-dag.test.mjs`, and `ci-static.mk`. Impact = CI helper scripts and tests only; zero change to `api`/`ui`/`e2e` publish behavior. Rollback = revert the `scripts/ci/**` commits.

## Feedback Loop
- [x] `clarification`: Task explicitly requires publishing to `ghcr.io/rhanka/sentropic-remote` (main-only, tagged by main sha, immutable, anonymous public pull check) and recording `configDigest`, `archiveDigest`, and pushed manifest `digest` in `release-receipts`. Existing manual `remote-candidate.yml` (`ghcr.io/rhanka/sentropic-apps-remote`) is left untouched.
- [x] `attention`: Coordinate with parallel branch `ci/release-receipt-tag` — keep edits in `release-receipts` limited to `needs:` and `--remote`.

## AI Flaky tests
- [x] Static and deterministic unit tests only; no live AI or registry calls.

## Orchestration Mode (AI-selected)
- [x] Mono-branch on `ci/publish-remote-image`.

## UAT Management (in orchestration context)
- [x] CI workflow and static tests only; no UI changes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & scope**
  - [x] Verify branch `ci/publish-remote-image` from `origin/main` (`67f5ff761a`).
  - [x] Inspect `validate-remote`, `publish-api-image`, `publish-ui-image`, `release-receipts`, and `scripts/ci/` contracts.
  - [x] Record `BRRP-EX1` and `BRRP-EX2` exceptions in `BRANCH.md`.
- [x] **Lot 1 — Remote image receipt and publisher scripts**
  - [x] Allow `remote` in `scripts/ci/image-receipt.mjs` (`producer: validate-remote`) and `scripts/ci/public-image.mjs` (`sentropic-remote`).
  - [x] Add `scripts/ci/publish-remote-image.mjs` (main-only guard, receipt verification, immutable sha tag collision refusal, anonymous pull check, digest verification, `GITHUB_OUTPUT` + `remote-image.published.json`).
- [x] **Lot 2 — Release receipt extension**
  - [x] Add `publish-remote-image` to `CHAIN_DELIVERY` and `--remote` flag in `scripts/ci/release-receipt.mjs`, recording `configDigest`, `archiveDigest`, and pushed manifest `digest` (validated when present and required when published).
- [x] **Lot 3 — Workflow wiring**
  - [x] Keep `validate-remote` running on main pushes even when `tested_tree == 'true'`, and save/upload `remote-image` artifact on main pushes without altering the 13 `packages/remote/Makefile` steps.
  - [x] Add main-only `publish-remote-image` job (`packages: write`, `concurrency: remote-image-publication`, `make ci-load-image`, `make docker-login`, `node scripts/ci/publish-remote-image.mjs`, upload `ghcr-remote-publication`).
  - [x] Minimally wire `publish-remote-image` into `release-receipts`, `ci-capacity-receipts`, and `remote-image` into `delete-transport-artifacts`.
- [ ] **Lot 4 — Tests & verification**
  - [ ] Add `scripts/ci/publish-remote-image.test.mjs` covering publisher behavior (immutable refusal, config/archive/manifest digest equality, anonymous pull check, main-only guard) and `ci.yml` static wiring (main-only, no PR publish, tested-vs-pushed digest equality, `release-receipts` wiring).
  - [ ] Update `scripts/ci/ci-dag.test.mjs`, `scripts/ci/release-receipt.test.mjs`, and `scripts/ci/ci-static.mk`.
  - [ ] Run `make test-ci-static`, `make test-ci-release-receipts`, `make test-ci-dag`, `make test-ci-tested-tree`, `make test-ci-expected-results`, `make test-ghcr-images`, `make test-ci-image-receipts`, and `make -f packages/remote/Makefile test-remote-pipeline` (repo workflow test).
- [ ] **Lot 5 — PR & CI green**
  - [ ] Open PR to `main` using `BRANCH.md` body and drive CI green.
