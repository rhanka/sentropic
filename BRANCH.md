# Feature: Offline comment exchange

## Objective
- [x] Implement the S3 offline exchange, questions, answers and references package APIs.

## Scope / Guardrails
- [x] Work in `tmp/remote-bar` on `feat/comments-exchange`.
- [x] Run bounded single-file checks locally and use GitHub for branch CI.
- [x] Keep review on a draft pull request.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/comments/**`
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `packages/cluster-mesh/tests/packaging/prepare.sh`
  - `packages/cluster-mesh/tests/packaging/prepare-artifacts.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/**`
- **Conditional Paths**:
  - `.github/workflows/**`
- **Exception process**:
  - [ ] Record the exception, reason, impact and rollback before an exception is used.

## Feedback Loop

- [x] Record the selected consumer lock integrity from the GitHub package candidate.

## AI Flaky tests
- [x] No provider-backed tests in the S3 scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** with isolated package changes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the contracts and confirm worktree, scope, registry version and verification constraints.
- [x] **Lot 1 — Exchange files**
  - [x] Define the browser-safe exchange model and validation.
  - [x] Implement strict YAML reading and deterministic writing.
  - [x] Implement record merge, import planning, place resolution and shareable output.
  - [x] Implement local storage, mutation and answer handling.
  - [x] Check `packages/comments/tests/exchange.spec.ts` and `packages/comments/tests/exchange-store.spec.ts`.
- [x] **Lot 2 — Document blocks and decision binding**
  - [x] Implement questions and answer history.
  - [x] Implement reference and document-set validation and resolution.
  - [x] Bind structured choices and exclude imported attribution.
  - [x] Check `packages/comments/tests/document-blocks.spec.ts` and `packages/comments/tests/decision-answer-choice.spec.ts`.
- [ ] **Lot 3 — Validation**
  - [x] Bump the package and align version references.
  - [x] Open the labelled draft pull request and start CI.
  - [ ] Record the final GitHub verdict in the build report.
- [ ] **Lot S3B — Exchange review**
  - [x] Require consent for existing thread state changes and use the target document identity.
  - [x] Restore damaged copies and handle erasure before the storage event.
  - [x] Require browser provenance for structured decisions and preserve historical markers.
  - [ ] Align exchange validation, answer history, and document-set localization.
  - [ ] Reuse the UTF-8 encoder.
  - [ ] Qualify exchange examples and the selected consumer tuple for comments 0.6.0.
