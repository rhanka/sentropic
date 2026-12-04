# Feature: Patch DOMPurify advisories

## Objective
- [x] Upgrade active DOMPurify resolutions to 3.5.1 for GHSA-hrxw-jjj6-2g2j and GHSA-qm7q-q8h9-jg8q.

## Scope / Guardrails
- [x] Use the isolated worktree and `ENV=test-sec-dompurify` as the last Make argument.
- [x] Use containerized lock authoring and keep historical snapshots intact.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package.json`
  - `package-lock.json`
  - `ui/package.json`
  - `ui/package-lock.json`
  - `docs/governance/kit/package.json`
  - `docs/governance/kit/package-lock.json`
  - `docs/governance/kit/artifact-weight.mk`
  - `scripts/ci/tool-locks.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
  - `.security/vulnerability-register.yaml`

## Feedback Loop

## AI Flaky tests
- [x] Keep existing test timeouts.

## Orchestration Mode (AI-selected)
- [x] Mono-branch.

## UAT Management (in orchestration context)
- [x] Qualify the dependency update through automated checks.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Create the worktree from `origin/main` and verify its branch.
  - [x] Capture the API and UI SCA failures.
- [ ] **Lot 1 — Patch and verify**
  - [x] Update the DOMPurify pins and regenerate active locks.
  - [x] Verify the artifact baseline comparison with the patched DOMPurify resolution.
  - [x] Verify both SCA gates.
  - [ ] Run UI typecheck and lint.
  - [ ] Run `ui/tests/utils/markdown.test.ts` and `ui/tests/utils/todo-chat-rendering.test.ts`.
- [ ] **Lot 2 — CI**
  - [ ] Open the pull request and verify CI.
