# Feature: Q5 release-receipt OCI tag on GHCR (stp-apps contract)

## Objective
- [x] On `main`, after the image publish jobs, publish an immutable OCI artifact to GHCR tagged `release-receipt-<main sha>` carrying `release-receipt.json` with, per image, `configDigest`, `archiveDigest`, the pushed manifest digest, the `tested_tree` qualification, and the api-tool image digest — pullable by main SHA by the sentropic-apps (stp-apps) qualification workflow. Owner decision: Q5 « Les deux (Recommandé) ».

## Scope / Guardrails
- [x] Scope limited to `.github/workflows/ci.yml` (one new job + one test invocation line), `scripts/ci/release-receipt-oci*.mjs` (new: CLI + shape + registry modules and their 3 test files), `Makefile` (one new phony test target), `BRANCH.md`.
- [x] Reuse the existing `release-receipts` job verdict, the `ghcr-api-e2e-publication` / `ghcr-ui-publication` artifacts, and `scripts/ci/public-image.mjs` anonymous-pull pattern; no duplication of the verdict logic.
- [x] Image build jobs untouched.
- [x] Make-only workflow, Docker-first, `ENV` last, never `ENV=dev`; zero Python (Node/shell only); no new container image; only binaries already on GitHub runners (docker, node, curl, jq) — `oras` is NOT installed on the runners and NOT used.
- [x] All new text in English.
- [x] Receipt format extensible for the Helium lane (`ci/publish-remote-image`): `images` is an ARRAY of per-image entries (same array-of-publications pattern as `scripts/ci/release-receipt.mjs`), so a `remote` image entry is appended without any schema change. Each module and test file stays under 150 lines (commit-size rule); the previous single-file draft (221 + 203 lines) was split into shape / registry / CLI modules with matching test files.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/release-receipt-oci.mjs` (CLI entry point)
  - `scripts/ci/release-receipt-oci-shape.mjs` (receipt build/validate, array of images)
  - `scripts/ci/release-receipt-oci-registry.mjs` (GHCR reads, immutability guard, OCI push)
  - `scripts/ci/release-receipt-oci-shape.test.mjs`
  - `scripts/ci/release-receipt-oci-shape-fixtures.mjs` (added in the Helium fix round)
  - `scripts/ci/release-receipt-oci-libraries.test.mjs` (added in the Helium fix round)
  - `scripts/ci/release-receipt-oci-registry.test.mjs`
  - `scripts/ci/release-receipt-oci-cli-fixtures.mjs` (added in the Helium fix round)
  - `scripts/ci/release-receipt-oci-cli.test.mjs` (added in the Helium fix round)
  - `scripts/ci/release-receipt-oci-push.test.mjs` (added in the Helium fix round)
  - `scripts/ci/release-receipt-oci-wiring.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception)**:
  - `.github/workflows/**` — exception `BR5-EX1` (declared below)
  - `scripts/ci/**` — exception `BR5-EX1` (declared below)
  - `Makefile` — exception `BR5-EX2` (declared below; default-forbidden path, one additive phony target only)
- **Exception process**:
  - [x] `BR5-EX1` declared in `## Feedback Loop` before touching any conditional path.
  - [x] `BR5-EX2` declared in `## Feedback Loop` before touching the Makefile.

## Feedback Loop
- [x] `clarification` `BR5-EX1` — Conditional Paths `.github/workflows/**` + `scripts/ci/**`.
  - Rationale: the Q5 contract requires a new CI job on `main` (`.github/workflows/ci.yml`) and its Node implementation + static tests (`scripts/ci/**`); the task explicitly names both as the change surface.
  - Impact: one additive job `release-receipt-tag` (needs the existing publish jobs, runs only on `refs/heads/main`, publishes only after the existing `release-receipts` verdict passes), one new script pair, one new test invocation line in `validate-ci-capacity-metrics`. No existing job, gate, filter or publish step is modified; image build jobs untouched. The `global` change-filter already covers `.github/workflows/**`, so this branch triggers the full image pipeline on its own PR — intended.
  - Rollback: delete the `release-receipt-tag` job block, the new `scripts/ci/release-receipt-oci*.mjs` files, the Makefile target and the test invocation line; the pre-existing `release-receipts` job and artifact upload are unchanged and keep working.
- [x] `clarification` `BR5-EX2` — Forbidden path `Makefile` (default-forbidden).
  - Rationale: repo rule "ALL commands via `make` targets only" requires the new static tests to run behind a Make target, like every other `scripts/ci/*.test.mjs` suite (`test-ci-release-receipts` precedent at Makefile:861).
  - Impact: exactly one additive `.PHONY` target `test-ci-release-receipt-oci` (3 lines) mirroring `test-ci-release-receipts`; no existing target modified.
  - Rollback: delete the 3-line target and its invocation line in `ci.yml`.
- [x] `attention` Tooling: `oras` is not present on GitHub `ubuntu-latest` runners and not installed anywhere in this repo; the OCI artifact is pushed with the runner's own `docker` (scratch image + `docker push`, same mechanism as `scripts/ci/api-tool-registry.mjs`) and verified through the anonymous GHCR token flow already implemented in `scripts/ci/public-image.mjs`. No new container image, no Python.
- [x] `attention` GHCR package visibility: the new package `rhanka/sentropic-release-receipts` is created private by default on first push; making it anonymously pullable by stp-apps is a one-time owner action in Chrome (package Settings -> change visibility to public), same as the existing `sentropic-api`/`sentropic-ui`/`sentropic-e2e`/`sentropic-ci-toolbox` packages (all verified anonymously pullable on 2026-12-20). The publisher job itself verifies the push with the workflow token (authenticated GHCR reads via `GHCR_TOKEN`, Helium fix round finding 3); the anonymous-pull check runs once the package is public. A durable comment next to the job in `ci.yml` carries this owner action so it survives this BRANCH.md (Helium fix round finding 10).
- [x] `clarification` `BR5-EX3` — Helium cross-review fix round (PR #1302, REVIEW-helium-round1.md, CHANGES REQUESTED).
  - Rationale: the independent Helium review found 6 blocking findings on the first implementation: (1) docker refs missing the `ghcr.io/` host (would push to Docker Hub), (2) the immutability guard read `manifest.layers[0].annotations` while `docker build` LABEL writes the image config, (3) anonymous-only GHCR reads break on the private-by-default package, (4) the `remote` image and published library digests were missing from the receipt, (5) an unpinned `docker/setup-buildx-action@v4`, (6) tests that did not exercise the real push path. All are fixed in this round; findings 7-10 (cross-checks, trigger hardening, shell/test hygiene, owner-action durability) are fixed too.
  - Impact: `scripts/ci/release-receipt-oci-registry.mjs` rewritten (ghcr.io-qualified `dockerRef`, config-label guard via the config blob, Basic-authenticated `/token` with `GHCR_TOKEN`, `--provenance=false`); `release-receipt-oci-shape.mjs` extended (`libraries` from `verdict.evidence.publications`, `remote` kind, sourceSha/image-pin cross-checks, tree validation); `release-receipt-oci.mjs` extended (`--remote-published`, `GHCR_TOKEN` env, push-mode sha cross-check, injectable fetch/push for tests); `ci.yml` job hardened (needs/if include `publish-remote-image` + `api-tool-registry-publish` success + `github.event_name == 'push'`, pinned buildx SHA, `ghcr-remote-publication` download, quoted `set --` args, concurrency group, durable owner-action comment); new `release-receipt-oci-cli.test.mjs`; Makefile target runs 4 test files. No existing job, gate or publish step modified; deploy-preprod hold intact; image build jobs untouched.
  - Rollback: revert the fix-round commits on this branch (they only touch the Q5 files listed in Allowed Paths + the `release-receipt-tag` job block + the Makefile target line); the pre-fix state is the previous commit on this branch.
- [x] `clarification` `BR5-EX4` — Helium cross-review round 2 (PR #1302, REVIEW-helium-r2.md, CHANGES REQUESTED).
  - Rationale: the round-2 review found one blocking regression from the round-1 fix: the `release-receipt-tag` gate unconditionally required `needs.api-tool-registry-publish.result == 'success'`, but that job only runs when `api` or `global` changed — so every UI-only and remote-only `main` push skipped the Q5 tag entirely. The review also noted two non-blocking hardening gaps applied in the same round: the config blob read back by `readRemoteManifest` was not digest-verified, and the receipt `tree` still accepted `null`.
  - Impact: the `release-receipt-tag` `if:` gate allows `skipped` for `api-tool-registry-publish` only when neither `api` nor `global` changed (failure/cancelled/unexpected skips still block); `readRemoteManifest` verifies `sha256(configBytes)` against `manifest.config.digest`; `buildReceipt`/`validateReceipt` fail closed on a missing tree. Wiring tests exercise the gate with the repo's own `evaluateSelection` grammar (remote-only, UI-only, api+global, failed, cancelled, unexpected skip). No existing job, gate or publish step modified; deploy-preprod hold intact; image build jobs untouched.
  - Rollback: revert the round-2 commits on this branch; the pre-fix state is commit `5e5969de3e`.

## AI Flaky tests
- [x] Deterministic static/unit tests only (node:test, no network, no Docker daemon required for the shape/guard tests); no live AI calls.

## Orchestration Mode (AI-selected)
- [x] Mono-branch on `ci/release-receipt-tag` (single PR to `main`, single CI cycle). No sub-agents needed: one coherent change surface.

## UAT Management (in orchestration context)
- [x] No UI changes; no user UAT. Qualification is the PR CI run plus the post-merge main run that publishes the first real `release-receipt-<sha>` tag.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `ci/release-receipt-tag` (done: `git branch --show-current`).
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, the `release-receipts` job, `scripts/ci/release-receipt.mjs`, `image-receipt.mjs`, `publish-image.mjs`, `public-image.mjs`, `api-tool-registry.mjs`.
  - [x] Declare exceptions `BR5-EX1` / `BR5-EX2` in this file before touching conditional/forbidden paths.
- [x] **Lot 1 — OCI receipt script (split into ≤150-line modules)**
  - [x] `scripts/ci/release-receipt-oci-shape.mjs`: `receiptTag`, `imageEntry`, `buildReceipt` (assembles `release-receipt.json` from the assess-chain verdict + downloaded `*-image.published.json` + api-tool registry digest; `images` is an array), `validateReceipt`.
  - [x] `scripts/ci/release-receipt-oci-registry.mjs`: `readRemoteManifest` (anonymous GHCR token flow), `immutabilityGuard` (existing tag never overwritten), `pushReceiptArtifact` (scratch-image OCI push via `docker`, post-push digest verification).
  - [x] `scripts/ci/release-receipt-oci.mjs`: thin CLI entry point wiring `build` and `push` modes.
- [x] **Lot 2 — Make target + workflow job**
  - [x] `Makefile`: `test-ci-release-receipt-oci` target (runs the 3 test files).
  - [x] `ci.yml`: `release-receipt-tag` job after the publish jobs; test invocation in `validate-ci-capacity-metrics`.
- [x] **Lot 3 — Static tests (3 files, each ≤150 lines)**
  - [x] `scripts/ci/release-receipt-oci-shape.test.mjs`: receipt shape (per-image configDigest/archiveDigest/manifest digest, tested_tree, api-tool digest, array extensibility with a `remote` kind), fail-closed validation.
  - [x] `scripts/ci/release-receipt-oci-registry.test.mjs`: immutability guard (absent tag passes, identical bytes no-op, different bytes refused, unexpected manifest refused) + `readRemoteManifest` (404→null, digest verification, HTTP errors).
  - [x] `scripts/ci/release-receipt-oci-wiring.test.mjs`: workflow wiring (job exists, needs, main-only, packages: write, artifact downloads, test invocation).
  - [x] Lot gate: `make test-ci-release-receipt-oci ENV=test-ci-capacity` green locally in Docker.
- [x] **Lot 5 — Helium fix round (REVIEW-helium-round1.md, all findings)**
  - [x] Findings 1-3 (registry): ghcr.io-qualified docker refs, config-label immutability guard, authenticated GHCR reads, `--provenance=false`.
  - [x] Findings 4+7 (shape/CLI): `remote` image + published library digests in the receipt, sourceSha/image-pin/tree cross-checks.
  - [x] Findings 5+8+9+10 (ci.yml): pinned buildx, `publish-remote-image` wiring, `github.event_name == 'push'`, api-tool result gate, concurrency, quoted args, upload-artifact on success only, durable owner-action comment.
  - [x] Finding 6 (tests): real pushed-structure fixture (config labels), `pushReceiptArtifact` tests, CLI build/push test files, wiring tests for pinning/remote/token/deploy-hold. Test files split into ≤150-line modules with shared fixture files (`*-fixtures.mjs`).
  - [x] Lot gate: `make test-ci-release-receipt-oci ENV=test-ci-capacity` green (34 tests), `make test-ci-expected-results` + `make ci-capacity-policy` + `make test-ci-release-receipts` + `make test-ci-static` green.
- [x] **Lot 6 — Helium fix round 2 (REVIEW-helium-r2.md, BR5-EX4)**
  - [x] Blocking: `release-receipt-tag` gate allows `skipped` api-tool-registry-publish when neither `api` nor `global` changed (UI-only / remote-only releases publish the Q5 tag again); failure/cancelled/unexpected skips still block.
  - [x] Wiring tests exercise the gate through `evaluateSelection` (remote-only, UI-only, api+global, failed, cancelled, unexpected skip) — RED first.
  - [x] `readRemoteManifest` verifies the config blob digest against `manifest.config.digest`.
  - [x] Receipt `tree` fails closed (no `null`).
  - [x] Lot gate: `make test-ci-release-receipt-oci ENV=test-ci-capacity` green (37 tests) + `make test-ci-dag` + `make test-ci-expected-results` + `make ci-capacity-policy` + `make test-ci-release-receipts` + `make test-publishable-manifests` + `make test-ci-package-qualification-dag` green.
- [x] **Lot 4 — Final validation**
  - [x] `make scope-check` before every commit (PASS C2 on all 7 commits; exception ids renamed `BRQ5-EXn` → `BR5-EXn` to match the harness grammar `/^BR\d+[a-z]?-EX\d+$/`).
  - [x] Atomic commits (7 commits, each ≤150 lines), selective `git add`, separate `make commit MSG="..."`.
  - [ ] Push, open PR to `main` with this BRANCH.md as body, drive CI green.
  - [ ] After merge: confirm the first `release-receipt-<main sha>` tag exists on GHCR; record the one-time package-visibility action for the owner.
