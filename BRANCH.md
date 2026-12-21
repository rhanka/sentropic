# Feature: Publish @sentropic/connector-host and @sentropic/skills to npm (PR 1 minus owner-gated items)

## Objective
- [ ] Make `@sentropic/connector-host` publishable (remove `private`, add `files`/`publishConfig`/LICENSE/README, bump `@sentropic/mcp-platform` range `^0.3.0` → `^0.4.4`) and add its Makefile publish targets + `ci.yml` publish job.
- [ ] Add the missing `@sentropic/skills` publish pipeline (Makefile `publish-skills`/`publish-skills-token` + `ci.yml` `publish-skills` job + `skills_publish` filter), modelled on `publish-mcp-platform`.
- [ ] Keep consumer/manifest checks green (`make check-publishable-manifests`, wiring/DAG/static tests).
- [ ] Owner-gated items are OUT of scope: `ubo-contracts` (DD6) and `mcp-connector-google` (proof-grade decision) are not touched.

## Scope / Guardrails
- [ ] Scope limited to `packages/connector-host/**`, `packages/skills/**` (no src changes), root `Makefile`, `.github/workflows/ci.yml`, `scripts/ci/**` guard wiring, root `package-lock.json` + `api/package-lock.json` (range refresh).
- [ ] Make-only workflow, no direct Docker/npm on host; `ENV=test-lib-publish` last argument.
- [ ] Zero Python; atomic commits <= 150 lines; selective `git add`; no attribution trailers; `make commit MSG="..."` only.
- [ ] Registry state verified 2026-12-21: `@sentropic/connector-host` 404 (never published), `@sentropic/skills` 404 (never published), `@sentropic/mcp-platform` latest `0.4.4`.
- [ ] First publish of each package requires the one-shot `bootstrap_publish_target` dispatch (NPM_TOKEN) then the npm Trusted Publisher attachment (owner rule, AGENTS.md) before steady-state OIDC publishes.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/connector-host/package.json`
  - `packages/connector-host/LICENSE`
  - `packages/connector-host/README.md`
  - `Makefile` (via `BRLP-EX1`)
  - `.github/workflows/ci.yml` (via `BRLP-EX2`)
  - `scripts/ci/publishable-manifests.mjs` (via `BRLP-EX3`)
  - `scripts/ci/publishable-ci-wiring.test.mjs` (via `BRLP-EX3`)
  - `scripts/ci/ci-expected-results.test.mjs` (via `BRLP-EX3`)
  - `package-lock.json` (via `BRLP-EX4`)
  - `api/package-lock.json` (via `BRLP-EX4`)
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/ubo-contracts/**`
  - `packages/mcp-connector-google/**`
  - `packages/*/src/**` (no source changes in this PR)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `scripts/ci/**`
- **Exception process**:
  - [x] `BRLP-EX1` (root `Makefile`): rationale = add `publish-connector-host`, `publish-connector-host-token`, `publish-skills`, `publish-skills-token` targets and extend the `ci-capacity-publish-dry-run` allow-list, modelled line-by-line on `publish-mcp-platform`. Impact = two new publish pipelines; no existing target modified except the dry-run allow-list case. Rollback = revert the Makefile commits.
  - [x] `BRLP-EX2` (`.github/workflows/ci.yml`): rationale = add `connector_host_publish` + `skills_publish` change filters and outputs, `publish-connector-host` + `publish-skills` jobs modelled on `publish-mcp-platform`, wire both into the `ci-gate` needs list, and add both slugs to the `bootstrap_publish_target` options, guard allow-list and bootstrap steps (first publishes). Impact = CI wiring only. Rollback = revert the ci.yml commits.
  - [x] `BRLP-EX3` (`scripts/ci/**`): rationale = register `connector-host` and `skills` in `STEADY_STATE_PUBLISHERS`/`BOOTSTRAP_TARGETS` (`skills` already in `PACK_TARGETS`; add `connector-host` pack lane) and update the wiring/expected-results test constants (dry-run count 21 → 23). Impact = guard inventory + test constants only. Rollback = revert the scripts/ci commits.
  - [x] `BRLP-EX4` (root `package-lock.json`, `api/package-lock.json`): rationale = refresh the `@sentropic/mcp-platform` range `^0.3.0` → `^0.4.4` in the `packages/connector-host` lock entries (workspace link unchanged; nested registry 0.3.0 entry dropped in favour of the workspace link). Impact = lockfile metadata only; no dependency version actually changes in the workspace tree. Rollback = revert the lockfile commits.

## Feedback Loop
- [x] `clarification`: Owner order 20/12 — PR 1 minus owner-gated items: publish `connector-host` + `skills` only; `ubo-contracts` (DD6) and `mcp-connector-google` stay untouched pending owner decisions.
- [x] `attention`: Both packages are first publishes (registry 404). Steady-state OIDC publish jobs will no-op (WARN skip) until the one-shot bootstrap dispatch + npm Trusted Publisher attachment happen on main; the owner configures Trusted Publishers per the AGENTS.md owner rule.

## AI Flaky tests
- [x] Static and deterministic unit tests only; no live AI or registry calls in the added wiring.

## Orchestration Mode (AI-selected)
- [x] Mono-branch on `feat/lib-publish-blocked` (single lane, no sub-agents).

## UAT Management (in orchestration context)
- [x] No UI changes; UAT is the CI gate plus local `make` verification targets (pack, typecheck, tests, manifest guard).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & scope**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, spec `INVENTORY.md` §3/§6 PR 1.
  - [x] Verify branch `feat/lib-publish-blocked` at `origin/main` (`c49cfd784b`).
  - [x] Verify npm registry state: `connector-host` 404, `skills` 404, `mcp-platform` 0.4.4.
  - [x] Rewrite `BRANCH.md` from `plan/BRANCH_TEMPLATE.md` with `BRLP-EX1..4` exceptions.
  - [x] Record baseline: `make scope-check ENV=test-lib-publish` PASS.
- [x] **Lot 1 — connector-host manifest**
  - [x] Remove `"private": true`; add `files` (`dist`, `README.md`, `LICENSE`); add `publishConfig` (`access: public`, `provenance: true`); bump `@sentropic/mcp-platform` `^0.3.0` → `^0.4.4`.
  - [x] Add `packages/connector-host/LICENSE` (copy root MIT LICENSE) and `packages/connector-host/README.md`.
  - [x] Refresh root `package-lock.json` + `api/package-lock.json` connector-host range entries.
  - [x] Lot gate: `make typecheck-connector-host ENV=test-lib-publish`, `make test-connector-host ENV=test-lib-publish` (22 passed).
- [x] **Lot 2 — connector-host publish pipeline**
  - [x] Makefile: `pack-connector-host`, `publish-connector-host`, `publish-connector-host-token` (model on mcp-platform); extend `ci-capacity-publish-dry-run` allow-list.
  - [x] `scripts/ci/publishable-manifests.mjs`: add `connector-host` to `STEADY_STATE_PUBLISHERS`, `BOOTSTRAP_TARGETS`, `PACK_TARGETS`.
  - [x] `ci.yml`: `connector_host_publish` filter + output, `publish-connector-host` job, `validate-connector-host` pack step, bootstrap option/guard/step, `ci-gate` needs.
  - [x] Lot gate: `make pack-connector-host ENV=test-lib-publish` PASS, `make test-publishable-manifests ENV=test-lib-publish` green.
- [x] **Lot 3 — skills publish pipeline**
  - [x] Makefile: `publish-skills`, `publish-skills-token` (model on mcp-platform, `build-skills` dep); extend dry-run allow-list.
  - [x] `scripts/ci/publishable-manifests.mjs`: add `skills` to `STEADY_STATE_PUBLISHERS`, `BOOTSTRAP_TARGETS`.
  - [x] `ci.yml`: `skills_publish` filter + output, `publish-skills` job (needs `validate-skills`), bootstrap option/guard/step, `ci-gate` needs.
  - [x] Lot gate: `make pack-skills ENV=test-lib-publish` PASS, `make test-publishable-manifests ENV=test-lib-publish` green.
- [x] **Lot 4 — Guard test constants & full verification**
  - [x] Update `scripts/ci/ci-expected-results.test.mjs` constants (dry-run publisher count 21 → 23, `publish-connector-host` upstream `publish-mcp-platform`).
  - [x] Run `make test-publishable-manifests`, `make test-ci-expected-results`, `make test-ci-dag`, `make test-ci-static`, `make test-ci-tested-tree`, `make test-ci-release-receipts`, `make test-ci-image-receipts`, `make test-ci-run-metrics`, `make test-ci-consumer-contracts`, `make test-ci-compatibility`, `make test-ci-installed-tuple`, `make check-eradicated-packages` — all green.
  - [x] `make check-publishable-manifests` (PR-context fixture): PASS, 24 public packages, BLOCK=[connector-host skills], errors=0 warnings=0.
  - [x] `make ci-capacity-publish-dry-run PACKAGE=connector-host` / `PACKAGE=skills`: both PASS.
  - [x] `make typecheck-skills` / `make test-skills` (136 passed) green.
  - [x] `make scope-check ENV=test-lib-publish` before every commit — PASS each time.
- [x] **Lot 5 — PR & CI green**
  - [x] Push branch, open PR to `main` with `BRANCH.md` body → PR #1305.
  - [x] CI fully green: run 50709637722 completed/success, 110 pass / 36 skipping / 0 fail; PR mergeStateStatus CLEAN. Head `82b145d4d653b06a88a7ad8cb7491f082a7ad361`.
