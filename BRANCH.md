# Feature: Remote chat attachments on the workstation

## Objective
- [x] Scope this branch to the workstation attachment contract and the handoff for the site.

## Scope / Guardrails
- [x] Work in `tmp/remote-attach` on `feat/remote-attach-workstation` from `52a9e8adea`.
- [x] Use isolated host tests with `ENV=test-ci10-b` for the installed harness scope target.
- [x] Leave the live trial and integration to the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/cluster-mesh/src/security/public-reads.ts`
  - [x] `packages/cluster-mesh/src/security/read-policy.ts`
  - [x] `packages/cluster-mesh/tests/security-public-reads.spec.ts`
  - [x] `apps/instance/host.ts`
  - [x] `apps/instance/read-log.ts`
  - [x] `apps/instance/read-log.test.ts`
  - [x] `apps/instance/relay.ts`
  - [x] `apps/instance/relay.test.ts`
  - [x] `packages/pages/server/app.ts`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/server/v1/public-pages.ts`
  - [x] `packages/pages/tests/pages-domain-router.test.ts`
  - [x] `packages/pages/tests/public-pages.test.ts`
  - [x] `apps/instance/public-reads.ts`
  - [x] `apps/instance/public-reads.test.ts`
  - [x] `apps/instance/uses/pages.ts`
  - [x] `apps/instance/deploy/render.mjs`
  - [x] `apps/instance/deploy/render.test.mjs`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.v1.json`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.preprod.yaml`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.prod.yaml`
  - [x] `apps/instance/deploy/files/preprod/installation.conf`
  - [x] `apps/instance/deploy/files/prod/installation.conf`
  - [x] `apps/instance/deploy/OPERATOR.md`
  - [x] `BRANCH.md`
  - [x] `packages/remote/src/ui/chat/**`
  - [x] `packages/remote/src/ui/ds/contract.ts`
  - [x] `packages/remote/src/ui/i18n/messages.ts`
  - [x] `packages/remote/tests/browser-gate/**`
  - [x] `packages/remote/**`
  - [x] `packages/cluster-mesh/**` (version 0.56.1: answer Claude questions from the page)
  - [x] `package-lock.json`, `api/package-lock.json`
  - [x] `scripts/ci/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
  - [x] `packages/pages/Makefile`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop

- [x] Defer the release entry to the workstation handoff when the package changelog has no Unreleased heading.

## AI Flaky tests

- [x] Use synthetic sessions and files for offline verification.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** (one workstation lane for conductor integration).

## UAT Management (in orchestration context)

- [ ] Qualify a picture and a PDF from the phone in Claude and Codex after the site and page lots land.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read repository rules, the attachment contract and the branch template. Verify the branch with harness.
- [ ] **Lot 1 — Wire and storage**
  - [x] Define and validate file and options records in `src/trunk/session-files.ts` and `src/trunk/session-options.ts`.
  - [x] Identify supported formats without decoding images or unpacking Office files.
  - [x] Anchor storage and cleanup in private runtime directories.
  - [x] Admit bounded uploads and validate their bytes before keeping them.
  - [x] Stream pieces into private directories, identify formats and apply limits and retention.
- [ ] **Lot 2 — Workstation conversation**
  - [ ] Gate uploads and options on the conversation and its control lease.
  - [ ] Build the attached message, protect retries and project transcript proof.
  - [x] Define the tool policy, terminal line and public transcript text.
  - [x] Integrate attachment references and retries into the native input and acknowledgement path.
  - [x] Route attachment extensions through the open conversation and its outbound record filter.
- [ ] **Lot 3 — Focused verification and handoff**
  - [ ] Run `tests/workstation/remote-agent/session-files*.spec.ts` and `tests/workstation/conversation/session-file-proof.spec.ts` against synthetic fixtures.
  - [ ] Record the site handoff, evidence and live checks in the requested report.

