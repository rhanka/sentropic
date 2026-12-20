# Feature: Q5 release-receipt OCI tag on GHCR (stp-apps contract)

## Objective
- [x] On `main`, after the image publish jobs, publish an immutable OCI artifact to GHCR tagged `release-receipt-<main sha>` carrying `release-receipt.json` with, per image, `configDigest`, `archiveDigest`, the pushed manifest digest, the `tested_tree` qualification, and the api-tool image digest — pullable by main SHA by the sentropic-apps (stp-apps) qualification workflow. Owner decision: Q5 « Les deux (Recommandé) ».

## Scope / Guardrails
- [x] Scope limited to `.github/workflows/ci.yml` (one new job + one test invocation line), `scripts/ci/release-receipt-oci.mjs` (new), `scripts/ci/release-receipt-oci.test.mjs` (new), `Makefile` (one new phony test target), `BRANCH.md`.
- [x] Reuse the existing `release-receipts` job verdict, the `ghcr-api-e2e-publication` / `ghcr-ui-publication` artifacts, and `scripts/ci/public-image.mjs` anonymous-pull pattern; no duplication of the verdict logic.
- [x] Image build jobs untouched.
- [x] Make-only workflow, Docker-first, `ENV` last, never `ENV=dev`; zero Python (Node/shell only); no new container image; only binaries already on GitHub runners (docker, node, curl, jq) — `oras` is NOT installed on the runners and NOT used.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/release-receipt-oci.mjs`
  - `scripts/ci/release-receipt-oci.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception)**:
  - `.github/workflows/**` — exception `BRQ5-EX1` (declared below)
  - `scripts/ci/**` — exception `BRQ5-EX1` (declared below)
  - `Makefile` — exception `BRQ5-EX2` (declared below; default-forbidden path, one additive phony target only)
- **Exception process**:
  - [x] `BRQ5-EX1` declared in `## Feedback Loop` before touching any conditional path.
  - [x] `BRQ5-EX2` declared in `## Feedback Loop` before touching the Makefile.

## Feedback Loop
- [x] `clarification` `BRQ5-EX1` — Conditional Paths `.github/workflows/**` + `scripts/ci/**`.
  - Rationale: the Q5 contract requires a new CI job on `main` (`.github/workflows/ci.yml`) and its Node implementation + static tests (`scripts/ci/**`); the task explicitly names both as the change surface.
  - Impact: one additive job `release-receipt-tag` (needs the existing publish jobs, runs only on `refs/heads/main`, publishes only after the existing `release-receipts` verdict passes), one new script pair, one new test invocation line in `validate-ci-capacity-metrics`. No existing job, gate, filter or publish step is modified; image build jobs untouched. The `global` change-filter already covers `.github/workflows/**`, so this branch triggers the full image pipeline on its own PR — intended.
  - Rollback: delete the `release-receipt-tag` job block, the new `scripts/ci/release-receipt-oci*.mjs` files, the Makefile target and the test invocation line; the pre-existing `release-receipts` job and artifact upload are unchanged and keep working.
- [x] `clarification` `BRQ5-EX2` — Forbidden path `Makefile` (default-forbidden).
  - Rationale: repo rule "ALL commands via `make` targets only" requires the new static tests to run behind a Make target, like every other `scripts/ci/*.test.mjs` suite (`test-ci-release-receipts` precedent at Makefile:861).
  - Impact: exactly one additive `.PHONY` target `test-ci-release-receipt-oci` (3 lines) mirroring `test-ci-release-receipts`; no existing target modified.
  - Rollback: delete the 3-line target and its invocation line in `ci.yml`.
- [x] `attention` Tooling: `oras` is not present on GitHub `ubuntu-latest` runners and not installed anywhere in this repo; the OCI artifact is pushed with the runner's own `docker` (scratch image + `docker push`, same mechanism as `scripts/ci/api-tool-registry.mjs`) and verified through the anonymous GHCR token flow already implemented in `scripts/ci/public-image.mjs`. No new container image, no Python.
- [x] `attention` GHCR package visibility: the new package `rhanka/sentropic-release-receipts` is created private by default on first push; making it anonymously pullable by stp-apps is a one-time owner action in Chrome (package Settings -> change visibility to public), same as the existing `sentropic-api`/`sentropic-ui`/`sentropic-e2e`/`sentropic-ci-toolbox` packages (all verified anonymously pullable on 2026-12-20). The publisher job itself verifies the push with the workflow token; the anonymous-pull check runs once the package is public.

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
  - [x] Declare exceptions `BRQ5-EX1` / `BRQ5-EX2` in this file before touching conditional/forbidden paths.
- [x] **Lot 1 — OCI receipt script**
  - [x] `scripts/ci/release-receipt-oci.mjs`: `build` (assemble `release-receipt.json` from the assess-chain verdict + downloaded `*-image.published.json` + api-tool registry digest) and `push` (immutability guard via registry tag read, scratch-image OCI push via `docker`, post-push digest verification).
- [x] **Lot 2 — Make target + workflow job**
  - [x] `Makefile`: `test-ci-release-receipt-oci` target.
  - [x] `ci.yml`: `release-receipt-tag` job after the publish jobs; test invocation in `validate-ci-capacity-metrics`.
- [x] **Lot 3 — Static tests**
  - [x] `scripts/ci/release-receipt-oci.test.mjs`: receipt shape (per-image configDigest/archiveDigest/manifest digest, tested_tree, api-tool digest), immutability guard (existing tag with same digest passes, different digest fails, overwrite never attempted), workflow wiring (job exists, needs, main-only, packages: write).
  - [x] Lot gate: `make test-ci-release-receipt-oci ENV=test-ci-capacity` green locally in Docker.
- [ ] **Lot 4 — Final validation**
  - [ ] `make scope-check` before every commit.
  - [ ] Atomic commits (<=150 lines each), selective `git add`, separate `make commit MSG="..."`.
  - [ ] Push, open PR to `main` with this BRANCH.md as body, drive CI green.
  - [ ] After merge: confirm the first `release-receipt-<main sha>` tag exists on GHCR; record the one-time package-visibility action for the owner.
