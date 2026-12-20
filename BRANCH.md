# ci: make the CI work under the GitHub merge queue (merge_group trigger)

## Objective
- [ ] Add the `merge_group` trigger (`types: [checks_requested]`) to `.github/workflows/ci.yml` and make every pull_request-only context expression merge_group-aware, so the conductor can enable the merge queue on `rhanka/sentropic` main (owner decision 19/12 ~21:30) without a full ~2 h CI rerun per open PR after each merge.

## Scope / Guardrails
- [ ] Scope limited to `.github/workflows/ci.yml`, `.github/workflows/no-coauthor-trailer.yml` (verification only), `scripts/ci/*.test.mjs` (static regression test) and `BRANCH.md`.
- [ ] No repository setting, ruleset or branch protection change: that is the conductor's act after this PR merges.
- [ ] Make-only workflow, no direct Docker/npm/npx; `ENV` last; never `ENV=dev`; never `make clean-all`; zero Python.
- [ ] Atomic commits under 150 lines, `git add <files>` then `make commit MSG="..."` as separate calls, no attribution trailer.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.github/workflows/ci.yml`
  - `scripts/ci/publishable-manifests.mjs` (BRCIQ-EX2)
  - `scripts/ci/publishable-manifests.test.mjs` (BRCIQ-EX4, fix round 20/12: EVENTS accepts merge_group assertion)
  - `scripts/ci/ci-merge-queue.test.mjs` (new static regression test)
  - `scripts/ci/ci-static.mk` (BRCIQ-EX3, run the new test in the existing target)
  - `scripts/ci/ci-expected-results.test.mjs` (BRCIQ-EX3, concurrency assertion)
  - `scripts/ci/publishable-ci-wiring.test.mjs` (BRCIQ-EX3, E2 SELECTED assertion)
  - `scripts/ci/ci-performance-report.test.mjs` (BRCIQ-EX3, VERIFY_BASE assertion)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**` (other than ci.yml)
  - `scripts/ci/*.mjs` (non-test helpers)
- **Exception process**:
  - [x] BRCIQ-EX1 — `.github/workflows/ci.yml` (declared here as Allowed Path; recorded as the branch exception because workflows are conditional by default). Rationale: the merge queue cannot run required checks unless the workflow declares the `merge_group` trigger and reads merge_group SHAs; without it the conductor's ruleset change would deadlock every merge. Impact: ci.yml gains a `merge_group` trigger and merge_group-aware base/head expressions; push and pull_request behaviour is unchanged (expressions fall back to the existing pull_request/push values). Rollback: revert the ci.yml diff; the trigger and expressions are additive and no other file depends on them.
  - [x] BRCIQ-EX2 — `scripts/ci/publishable-manifests.mjs` (conditional path). Rationale: `validate-publishable-manifests` passes `CI_MANIFEST_EVENT: ${{ github.event_name }}`, which is `merge_group` on a merge queue run; the guard's EVENTS allow-list rejects unknown events fail-closed, so the required check would fail on every merge_group run without this one-word addition. Impact: `merge_group` is accepted as a CI event name; no classification behaviour changes. Rollback: remove `merge_group` from the EVENTS set (single line).
  - [x] BRCIQ-EX3 — `scripts/ci/ci-static.mk` + three existing `scripts/ci/*.test.mjs` (conditional paths). Rationale: the new static regression test must run in the pipeline, and three existing tests assert the exact expressions this branch changes (concurrency group, E2 SELECTED, VERIFY_BASE); leaving them unchanged would fail CI. Impact: `test-ci-static` also runs `ci-merge-queue.test.mjs`; the three assertions are updated to the new merge_group-aware expressions and keep their original intent. Rollback: revert the four file diffs.
  - [x] BRCIQ-EX4 — `scripts/ci/publishable-manifests.test.mjs` (declared in Allowed Paths; recorded as the branch exception because test helpers are conditional by default). Rationale: Helium review finding 2 requires an assertion that the guard's EVENTS allow-list accepts `merge_group` (publishable-manifests.mjs:421) and still rejects unknown events; without it the BRCIQ-EX2 one-word addition is unpinned and can regress silently. Impact: one additive test in the existing fixture file; no production code changes. Rollback: delete the appended test and restore the import line.

## Feedback Loop
- [ ] none yet

## AI Flaky tests
- [x] None expected. No AI path is touched; the new test is a static YAML/text assertion suite.

## Orchestration Mode (AI-selected)
- [x] Mono-branch. One builder, one test cycle, no sub-workstream.

## UAT Management (in orchestration context)
- [x] No UI UAT: CI-only change. Qualification is the PR's own CI run plus the static regression test; the real merge_group run can only be observed after the conductor enables the queue (post-merge act, out of scope here).

## Plan / Todo (lot-based)
- [x] Lot 0 — Baseline & constraints
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`.
  - [x] Work directly in the provided clone `/home/antoinefa/src/sentropic/tmp/clones/ci-mq` on branch `ci/merge-queue-trigger` (from origin/main); verified with `git branch --show-current`.
  - [x] No dev environment needed (CI-only change); no ports, no `ENV=dev`.
  - [x] Confirm command style: `make ... ENV=<env>` with `ENV` last.
  - [x] Declare `BRCIQ-EX1` for `.github/workflows/ci.yml`.
  - [x] Inventory required checks on main via the GitHub API: `changes`, `enforce-package-bump`, `validate-publishable-manifests`, `ci-gate` (workflow ci.yml) and `scan / scan-commits` (workflow no co-author trailer → reusable `rhanka/h2a/.github/workflows/no-coauthor-trailer.yml`, job `scan-commits`; caller job id `scan`).
  - [x] Verify `no-coauthor-trailer.yml` already declares `merge_group: types: [checks_requested]` and the reusable workflow emits job names `scan-commits` / `hook-selftest` (check context `scan / scan-commits` matches).

- [x] Lot 1 — merge_group trigger and merge_group-aware expressions in ci.yml
  - [x] Add `merge_group: types: [checks_requested]` to the `on:` block.
  - [x] Concurrency: group on `github.event.merge_group.head_ref || github.ref` so merge_group runs neither cancel each other nor PR runs; keep `cancel-in-progress` true only for pull_request.
  - [x] `enforce-package-bump`: run on pull_request OR merge_group; base/head SHAs from `github.event.pull_request.* || github.event.merge_group.*`; `BASE` ref from `github.base_ref || github.event.merge_group.base_ref` (fix round 20/12: base_ref = refs/heads/main, never the gh-readonly-queue head_ref).
  - [x] `changes`: pass `base`/`ref` to both dorny/paths-filter steps (`github.event.pull_request.base.sha || github.event.merge_group.base_sha` / `...head.sha || ...head_sha`); checkout with `fetch-depth: 0` so the base..head diff resolves under merge_group (fix round 20/12, Helium caveat); make the engram-e2 SELECTED expression pull_request-only and the CI_SELECTION_CONTEXT headSha merge_group-aware.
  - [x] `validate-publishable-manifests`: `CI_MANIFEST_BASE_SHA` falls back to `github.event.merge_group.base_sha`.
  - [x] `consumer-contracts`: VERIFY_BASE/VERIFY_HEAD and checkout ref fall back to merge_group SHAs.
  - [x] `qualify-engram-e2` stays pull_request-only (topic branch qualification, not a required check).
  - [x] `delete-transport-artifacts` fork guard: documented merge_group as same-repository (no `github.event.pull_request` on merge_group).
  - [x] `scripts/ci/publishable-manifests.mjs`: accept `merge_group` in the EVENTS set (fail-closed otherwise).
  - [x] Lot gate: `make test-ci-static test-ci-expected-results test-publishable-manifests test-ci-performance-report test-ci-tested-tree test-ci-dag ci-capacity-policy test-ci-run-metrics test-ci-release-receipts test-ci-compatibility test-ci-consumer-contracts test-ci-installed-tuple ENV=test-ci-mq` all green locally in Docker.

- [x] Lot 2 — Static regression test
  - [x] New `scripts/ci/ci-merge-queue.test.mjs` (node:test, same pattern as `ci-static.test.mjs`): asserts the `merge_group` trigger with `checks_requested` exists in ci.yml and no-coauthor-trailer.yml, the merge_group-aware concurrency group, enforce-package-bump base/head, both changes path filters, validate-publishable-manifests and consumer-contracts base/head, and that ci-gate stays fail closed.
  - [x] Wired into the existing `test-ci-static` target (scripts/ci/ci-static.mk) so it runs in `validate-ci-capacity-metrics`; updated the three existing assertions that pin the changed expressions (ci-expected-results, publishable-ci-wiring, ci-performance-report).

- [x] Lot 2b — Fix round 20/12 (Helium review CHANGES REQUESTED, /home/antoinefa/src/sentropic/.tmp/rv/pr1295/REVIEW-helium.md)
  - [x] Finding 1: `enforce-package-bump` BASE now reads `github.event.merge_group.base_ref` (refs/heads/main), not the gh-readonly-queue `head_ref`; the test pins base_ref and asserts head_ref never appears in the job.
  - [x] Finding 2a: `workflowExpected(ci, { event: 'merge_group', ref: 'refs/heads/gh-readonly-queue/main/pr-1295-abc123', ... })` asserts enforce-package-bump + validate-publishable-manifests selected, qualify-engram-e2 unselected, zero publish/deploy jobs selected.
  - [x] Finding 2b: ci-gate fail-closed asserted through `evaluateExpected` on the merge_group expected set (skipped/failed/cancelled/missing of each required check rejected).
  - [x] Finding 2c: `publishable-manifests.test.mjs` asserts `normalizeContext` accepts `merge_group` (and the other EVENTS) and rejects unknown events.
  - [x] Finding 2d: `validate-chat-core` QUALIFY_HEAD_SHA asserted merge_group-aware in ci-merge-queue.test.mjs.
  - [x] Caveat: `changes` checkout now uses `fetch-depth: 0` so the dorny/paths-filter base_sha..head_sha diff resolves under merge_group; asserted in ci-merge-queue.test.mjs.

- [ ] Lot 3 — Commits, push, PR
  - [ ] Atomic commits (<150 lines each) with BRANCH.md checkboxes updated in each commit; `make scope-check` before every commit.
  - [ ] Push branch, open the PR ready (not draft) with BRANCH.md as body.
  - [ ] Drive CI to green; close findings.
  - [ ] Do NOT merge. Final message: PR number, head, CI status, required checks + emitting workflow/job, and what the conductor must set in the ruleset.
  - [ ] `make clean-node-modules` at the end.
