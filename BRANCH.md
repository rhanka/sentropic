# Feature: Remote chat attachments, with the limits and suspension of cluster-mesh 0.57.0

## Objective
- [x] Deliver the workstation, site and conversation page attachment contract.

## Scope / Guardrails
- [x] Work in `tmp/remote-attach` on `feat/remote-attach-workstation` from `52a9e8adea`.
- [x] Use isolated host tests and select the installed harness scope target with `ENV=test-ci10-b`.
- [x] Leave the live trial and integration to the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/**`, `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (0.57.0)
  - [x] `packages/remote/equivalence.json`, `packages/remote/package*.json`, `packages/remote/src/ui/ds/{contract,reading}.ts`, `packages/remote/tests/**` (Markdown)
  - [x] `packages/cluster-mesh/src/trunk/index.ts`
  - [x] `packages/cluster-mesh/src/trunk/session-*.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/claude-turns.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/index.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/session-file-text.ts`
  - [x] `packages/cluster-mesh/src/workstation/conversation/wire-screen.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/file-*.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/service.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-*.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/trunk-client.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/types.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/up-native-effects.ts`
  - [x] `packages/cluster-mesh/tests/workstation/conversation/session-file-proof.spec.ts`
  - [x] `packages/cluster-mesh/tests/workstation/remote-agent/session-files-*.ts`
  - [x] `packages/auth-ui/tests/**` (inherited merge)
  - [x] `packages/pages/**` (inherited merge)
  - [x] `apps/instance/deploy/OPERATOR.md` (inherited merge)
  - [x] `apps/instance/uses/pages.ts` (inherited merge)
  - [x] `apps/joint/src/config.ts` (inherited merge)
  - [x] `.github/workflows/ci.yml`
  - [x] `packages/remote/src/broker/**`
  - [x] `packages/remote/src/audit/broker.ts`
  - [x] `packages/remote/src/chat/**`
  - [x] `packages/remote/src/main.ts`
  - [x] `packages/remote/src/server/**`
  - [x] `packages/remote/src/ui/**`
  - [x] `packages/remote/tests/**`
  - [x] `packages/remote/equivalence.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `tmp/conductor-perf/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/cluster-mesh/package.json`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop

- [x] Defer the release entry to the workstation handoff when the package changelog has no Unreleased heading.
- [ ] Qualify the provisional attachment types in the permitted tool sessions during B0.
- [x] `BR1414-EX1`: `packages/pages/server/router.ts`, `packages/pages/server/app.ts`; reason: the follow address and its wiring (counter, service, comments option) live there; impact: routing and construction only, no other route changes; rollback: revert the wiring lines.
- [x] `BR1414-EX2`: `packages/pages/docs/mcp.md`; reason: the document of the tools must name `waiting` and the follow tool; impact: text only; rollback: revert.
- [x] `BR1414-EX3`: `packages/pages/deploy/v1/k8s/base/ingress.yaml`; reason: the follow address is public on the site host like `api/comments`, which the same rule already lists; impact: one `api/follow` alternative in that rule only, overlays replace the host argument unchanged; rollback: remove the alternative.
- [x] `BR1414-EX4`: `packages/pages/shell/svelte/src/**`; reason: the reader shows who listens and the stop (screens S6); impact: one line under the panel title and one repeated question; rollback: revert the shell commits.
- [x] `BR1414-EX5`: `apps/joint/src/config.ts`, `apps/instance/uses/pages.ts`; reason: the operator must be able to set `PAGES_FOLLOW_SENDING`; impact: one accepted name in each list; rollback: remove it.
- [x] `BR1414-EX6`: `packages/pages/Makefile`, `.github/workflows/ci.yml`; reason: the `comment-follow-screenshots` artifact of the database gate, as for public access; impact: opt-in `PAGES_FOLLOW_SCREENSHOTS=1` only; rollback: remove the two blocks and the upload step.
- [x] `BR1414-EX7`: `packages/remote/tests/repository/ci-workflow.repo-test.ts`; reason: the pipeline contract test compares the whole `test-pages-db` command, which now carries `PAGES_FOLLOW_SCREENSHOTS=1` (EX6); impact: one expected command string only; rollback: remove the variable from the workflow and this line together.
- [x] `BR1414-EX8`: `packages/remote/src/ui/chat/**`, `packages/remote/tests/browser-gate/**`; reason: the Design System points on the Remote question card ship in the same image; impact: spacing, alignment and button width only; rollback: revert the merge of `fix/remote-bar-look`.
- [x] `BR1414-EX9`: `.github/workflows/ci.yml`; reason: `ci-capacity-receipts` waited for a runner in a cancelled run and held the next one; impact: no receipt for a cancelled run; rollback: remove the `!cancelled()` condition.
- [x] `BR1414-EX10`: `apps/instance/deploy/OPERATOR.md`; reason: the operator must know the exact value and the rollback of `PAGES_FOLLOW_SENDING`; impact: text only; rollback: revert.
- [x] BR057-EX1: the PostgreSQL lane of the CI also runs `tests/security-`. Reason: the limits and strikes must be proved on real PostgreSQL. Impact: one more scope in an existing lane. Rollback: remove the line.

## AI Flaky tests

- [x] Use synthetic sessions and files for offline verification.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** (one workstation lane for conductor integration).

## UAT Management (in orchestration context)

- [ ] Qualify a picture and a PDF from the phone in Claude and Codex after the site and page lots land.

## Plan / Todo (lot-based)
