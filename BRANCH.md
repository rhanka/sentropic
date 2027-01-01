# Fix: assistants can publish and be disconnected, workstations enrol

## Objective
- [x] An assistant publishes a page, and each refusal names the argument and the rule (#1493 and its complement).
- [x] A person lists and cuts the connections of their assistants (#1492).
- [x] One command enrols a workstation on a Remote site (#1491).

## Scope / Guardrails
- [x] Work only in `tmp/remote-attach` on branch `feat/assistants-train`, which merges the three branches above.
- [x] No container, dependency installation or build on this machine; GitHub runs them.
- [x] Versions, pins and lock files are set by the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/**`
  - [x] `packages/auth-hono/**`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/mcp-platform/**`
  - [x] `packages/pages/docs/mcp.md`, `packages/pages/server/v1/comments-tool.ts`, `packages/pages/tests/**`
  - [x] `packages/remote/**`
  - [x] `apps/instance/**`, `apps/auth-idp/**`
  - [x] `api/src/config/env.ts`, `api/src/services/**`, `api/src/scripts/oauth-provision-client-documents.ts`, `api/tests/**`
  - [x] `scripts/ci/compatibility-classifier.test.mjs`
  - [x] `package-lock.json`, `api/package-lock.json`, `ui/package-lock.json` (conductor only)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**` (none changed)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] `BR01-EX1` — Three requests and one complement in one branch: reason — the owner asked for one test cycle; impact — one release of cluster-mesh, 0.62.0; rollback — revert the merge of the part at fault.

## AI Flaky tests
- [x] No AI test touched.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**: one integrated branch, one final test cycle.

## UAT Management (in orchestration context)
- [ ] One owner trial in preproduction: cut a connection, publish from ChatGPT, enrol a workstation.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Integration**
  - [x] Merge the three branches, one version per package.
- [ ] **Lot 2 — Final validation**
  - [ ] Complete continuous integration, verdict of two architects, owner approval.
