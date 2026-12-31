# Feature: Remote reads the answers aloud

## Objective
- [ ] A finished answer is read by a voice of the device on a tap (A1), and each new answer by itself in hands-free (A2).

## Scope / Guardrails
- [x] Make-only workflow; isolated worktree `tmp/stp-engines`; no docker, install, build or test on this machine: GitHub runs them.
- [x] At most 450 added lines and 4 pushes; draft PR; never merged by the agent. No version bump: Remote is private.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Feedback Loop
- [x] `attention`: PR 1457 also changes `packages/remote`; changes stay local to the chat files.

## AI Flaky tests
- [x] No AI provider involved.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**: one package, one CI cycle.

## Plan / Todo (lot-based)
- [x] **Lot A1: read on a tap**
  - [x] `speech.ts`: skipped parts, language per paragraph, local voices only, one sentence at a time, lost end.
  - [x] Button under each finished answer, Stop above the field, notice without a voice.
- [ ] **Lot A2: hands-free**
  - [ ] New answers only; silent while the person writes; one sentence when the agent waits; screen kept on.
- [ ] **Lot N: validation**
  - [ ] CI green: `test-remote`, `test-remote-browser`, `typecheck-remote`, `lint-remote`, `build-remote`.
  - [ ] UAT by the owner on iPhone and Android.
