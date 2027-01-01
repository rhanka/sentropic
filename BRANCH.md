# Feature: Remote reads the answers aloud

## Objective
- [ ] A finished answer is read by a voice of the device on a tap (A1), and each new answer by itself in hands-free (A2).

## Scope / Guardrails
- [x] Make-only workflow; isolated worktree `tmp/stp-engines`; no docker, install, build or test on this machine: GitHub runs them. At most 450 added lines and 4 pushes; draft PR; never merged by the agent. No version bump: Remote is private.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`

## Feedback Loop
- [x] `attention`: PR 1457 also changes `packages/remote`; changes stay local to the chat files.
- [x] FIX-B: keep the iPhone default until voices are listed, allow Read with a draft, and fix hands-free toggling. Four regressions covered in `chat-speech.test.ts`.

## AI Flaky tests
- [x] No AI provider involved.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**: one package, one CI cycle.

## Plan / Todo (lot-based)
- [x] **Lot A1: read on a tap**
  - [x] `speech.ts`: skipped parts, language per sentence, local voice selection, lost end. Button under each finished answer, Stop above the field, notice without a voice.
- [x] **Lot A2: hands-free**
  - [x] New answers only; silent while the person writes; one sentence when the agent waits; screen kept on.
- [ ] **Lot N: validation**
  - [ ] CI green for the Remote lanes, then UAT by the owner on iPhone and Android.
