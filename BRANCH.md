# Feature: Claude questions in the remote page

## Objective
- [ ] A question that Claude asks appears in the remote page and is answered from it, whether it was asked before or after the page was opened.

## Scope / Guardrails
- [x] Worktree `tmp/claude-questions`, branch `feat/remote-claude-questions` from `origin/main`.
- [x] Claude and its AskUserQuestion tool only. The other permissions keep what they have.
- [x] Keep the publication format compatible with a running workstation reader.
- [x] No local suite, container, browser or install in this branch. The tests run on GitHub.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/assets/claude-live-text/**`
  - `packages/cluster-mesh/src/workstation/conversation/wait-notices.ts`
  - `packages/cluster-mesh/tests/**`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/package.json`
  - `packages/remote/src/chat/**`
  - `packages/remote/src/broker/broker.ts`
  - `packages/remote/src/server/chat-command-routes.ts`
  - `packages/remote/src/ui/chat/**`
  - `packages/remote/src/ui/ds/**`
  - `packages/remote/src/ui/i18n/messages.ts`
  - `packages/remote/tests/**`
  - `packages/remote/package.json`
  - `packages/remote/equivalence.json`
  - `packages/remote/README.md`
  - `package-lock.json`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/**`
  - `packages/cluster-mesh/src/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Declare a BRxx-EXn exception in the feedback loop with reason, impact and rollback before changing scope.

## Feedback Loop
- [x] BR3012q-EX4 allows `packages/cluster-mesh/src/workstation/conversation/wait-notices.ts` to keep a question visible when its answer ID is withdrawn. Rollback restores the reader's generic notice for that transition.
- [x] Remove a cancelled Claude answer offer as soon as an in-flight rename returns.
- [x] Complete a remote answer after clear or resume with a new session, transcript and reader.
- [x] Withdraw the remote Claude answer and keep the read-only question if the silent child fails.
- [x] BR3012q-EX3 allows the version number alone in `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json` and `api/package-lock.json`: the package publishes one version, and these files repeat it. Rollback restores the former number.
- [x] BR3012q-EX2 allows `packages/cluster-mesh/src/workstation/conversation/consent.ts`: the sharing agreement still says that the phone answers a single-choice question. Only that sentence changes. Rollback restores the sentence.
- [x] BR3012q-EX1 allows `.github/workflows/ci.yml` to upload the synthetic question captures from the existing Remote browser job. Rollback removes only the upload step.

## AI Flaky tests
- [x] No AI tests in the change.

## Orchestration Mode (AI-selected)
- [x] Single branch with one final validation cycle.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the rules, the ticket, the answer contract and the trial notes.
  - [x] Write the cut before the code.
- [x] **Lot 1 — Claude module**
  - [x] Offer an open question to a reader that comes later, with one id for each agreement.
  - [x] Keep the question open longer than the ten seconds that Claude gives to a hook.
  - [x] Cover both in `plugin-question.spec.ts` and in `plugin-barriers.spec.ts`.
  - [x] Carry each form of answer through the reader of the workstation, when it comes after the question.
- [x] **Lot 2 — Page server**
  - [x] Accept one to four answers, with several options or own words.
  - [x] Cover each accepted and refused form, and keep their content out of the audit.
- [x] **Lot 3 — Page**
  - [x] Read one to four questions, with single and multiple choice and own words, and send them together.
  - [x] Show the questions whole, with one line, when they are answered on the workstation.
  - [x] Cover the reader of the request, the card, the answer sent and the phone gate at 390 and 1440 px.
- [x] **Lot 4 — Documents and versions**
  - [x] Amend section 7.6 of the spec, the two README files and the changelog.
  - [x] Prepare version 0.56.1 of cluster-mesh.
- [ ] **Lot 5 — Final validation**
  - [ ] Tests and type checks on GitHub.
  - [ ] Pictures of the built page beside the approved mockup, sent to the design system before preproduction.
  - [ ] Owner acceptance: question first, page after, at 1440 and 390 px.
