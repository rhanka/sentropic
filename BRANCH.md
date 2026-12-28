# Feature: any CLI as conductor — step 1 stamp, step 2 caller proof

## Objective
- [x] Stamp process start time on local presence writes when absent (review B8, answer 6).
- [x] Add one unused caller-session proof that works the same for claude, codex, muse, agy and vibe (review B1–B7, B10).

## Scope / Guardrails
- [ ] Work only in worktree `tmp/pages-mcp` on branch `feat/any-cli-conductor` from `origin/main`.
- [ ] Code only under `packages/cluster-mesh/src/workstation/local/h2a/runtime`.
- [ ] Tests only under `packages/cluster-mesh/tests/workstation`.
- [ ] Make-only workflow; `nice -n 19`; `ENV=test-any-cli` as the last argument; one worker.
- [ ] No image build, no end-to-end test, no version change, no commit in this step.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/local-files/presence.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/tools-capabilities.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/caller-proof.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/caller-session.ts`
  - [x] `packages/cluster-mesh/tests/workstation/local-h2a-presence-starttime.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/caller-proof-fixtures.ts`
  - [x] `packages/cluster-mesh/tests/workstation/caller-proof.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/caller-proof-edge.spec.ts`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/trust/role-proof.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/agent-switch.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/vibe-delegation.ts`
  - [x] `packages/cluster-mesh/package.json`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] None.

## Feedback Loop
- [x] Binding review: `.tmp/session-model-inventory/REVIEW-ANY-CLI-wonder.md` (verdict NOT READY).
- [x] Design read only where the review does not contradict it: `.tmp/any-cli/DESIGN.md`, `TOPOLOGY.txt`.

## AI Flaky tests
- [x] No model call runs in the scoped unit tests of this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [x] No UAT in this step: the new proof is not wired to any caller.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Confirm worktree branch `feat/any-cli-conductor` from `origin/main` before any edit.
  - [x] Read `rules/MASTER.md`, the binding review, the design and `TOPOLOGY.txt`.
  - [x] Confirm at least 45 GB free before container checks; record the real value.
- [x] **Lot 1 — Start-time stamp at write (review B8)**
  - [x] Write the stamp tests first and see them fail.
  - [x] Stamp `startTime` in `writePresenceUnfenced` when missing, for local records with a pid.
  - [x] Never overwrite a different existing `startTime`; never touch mirrored records.
  - [x] Lot gate: scoped unit tests of the changed files only.
- [x] **Lot 2 — One caller proof for every tool, unused (review B1–B7, B10)**
  - [x] Write the fake-process-tree tests first and see them fail.
  - [x] Add the corrected-names tool table for claude, codex, muse, agy and vibe.
  - [x] Add `proveCallerSession` with a fake process tree exerciser: codex same-name helper, stacked truncated muse, child vibe-rs, renamed binary, shell anchor, central multi-attachment, direct child, reader+MCP pair, recycled pid, change during walk.
  - [x] Fail closed for unknown or unmeasured tools.
  - [x] Keep `localSessionOwner`, `MCP_HELPERS`, the tmux path, `launchedTerminal` and every refusing environment check unchanged; wire no caller.
  - [x] Lot gate: scoped unit tests of the changed files only.
- [x] **Lot 3 — Final validation of this step**
  - [x] `make typecheck-cluster-mesh` with `ENV=test-any-cli` last.
  - [x] `make lint-cluster-mesh` with `ENV=test-any-cli` last.
  - [x] Scoped unit tests of the changed files with `ENV=test-any-cli` last, one worker.
  - [x] Leave the tree unstaged in commit groups under 150 lines; write the report outside the repository.
