# Feature: Origin of a page comment (LOT A, server part)

## Objective
- [x] Say whether a page comment was written by a person, by an AI through MCP, or by an AI and then approved by a person.
- [x] Server part only: commits A1, A2 and A4 of the comments design; the label and the button on the page follow in another branch.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/mesh-levels` on branch `feat/pages-comment-origin`.
- [x] No migration, no new dependency, no package version change.
- [x] Make-only workflow, no direct Docker commands.
- [x] Root workspace `~/src/sentropic` reserved for user dev/UAT (`ENV=dev`) and left untouched.
- [x] Test campaigns run in CI, never on `ENV=dev`.
- [x] All new code text in English; French only for the words shown in an export.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/pages/core/src/review/**`
  - [x] `packages/pages/server/comments/**`
  - [x] `packages/pages/server/v1/comments-tool.ts`
  - [x] `packages/pages/tests/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] `BR1413-EX1`: `packages/pages/docs/mcp.md`; reason: the document of the tools must name the new fields and the refusal; impact: text only; rollback: revert.
- [x] `BR1413-EX2`: `packages/remote/tests/browser-gate/pane.browser.ts`; reason: one simulated gesture could rest just before the end of the list and block the check of another branch; impact: test only; rollback: one gesture.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one server change, deployed before the screens that show it.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: no new screen here; the list and the export are checked on preproduction.

## Plan / Todo (lot-based)
- [x] **Lot 1 — One definition of the origins (A1)**
  - [x] `core/src/review/origin.ts`, used by the comments list with `origin`, `approval` and `revision`.
- [x] **Lot 2 — Export (A2)**
  - [x] JSON fields and French wording for each origin.
- [x] **Lot 3 — The server stores the approval (A4)**
  - [x] Only the page session of the author approves; an MCP client never does.
- [ ] **Lot N — Final validation**
  - [x] Independent review, its nine findings corrected.
  - [ ] CI green, database suite included.
