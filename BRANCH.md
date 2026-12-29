# Hotfix: one function of the installed API image

## Objective
- [x] Change one function in the compiled programs of the installed image, without a new compilation; never merge this branch.

## Scope / Guardrails
- [x] Base `fd8807b694`; isolated worktree `tmp/mesh-levels`; `ENV=` last in every `make` command.
- [x] Reviewed files only (section 4 part 1 of the hotfix lane); no other path may change.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `.security/audit-allowlist.json`
  - `.security/vulnerability-register.yaml`
  - `BRANCH.md`
  - `api/Dockerfile`
  - `api/ci/shared-code-helper.mjs`
  - `api/src/routes/auth/oauth.ts`
  - `api/src/utils/numeric-code.ts`
  - `api/tests/unit/numeric-code.test.ts`
  - `packages/cluster-mesh/src/engram-memory/manifest.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`

## Feedback Loop
- [x] H1 cherry-pick `2bebb4d6a4` applied cleanly (3 files).
- [x] The sources of this branch are used by the tests only; no compiled source reaches the image.
- [x] `manifest.ts` carries the three contract digests of `main`, so the test toolbox starts.

## AI Flaky tests
- [x] Not applicable; no provider/network test in scope.

## Orchestration Mode (AI-selected)
- [x] Mono-branch + cherry-pick H1; the other lots are written in place.

## UAT Management
- [x] No UAT on this branch; the owner approves the published image from the lane run summary.

## Plan / Todo (lot-based)
- [x] Lot 0 — Confirm branch, base and reviewed-file list.
- [x] Lot 1 (H1) — `oauth.ts`, `numeric-code.ts`, `numeric-code.test.ts`.
- [x] Lot 2 (H2) — `api/Dockerfile`: old stage renamed `production-rebuild`; `production` starts from the installed image and runs `api/ci/shared-code-helper.mjs`.
- [x] Lot 3 (H3) — Dated exception to 2027-01-05 in `.security/` (allowlist + register entry).
- [x] Lot 4 — Contract digests of `main` in `manifest.ts`.
- [ ] Lot 5 — Push, run branch CI; `build-api-image`, `api-image-guards`, `test-api-sut` and `smoke-idp-screens` green.
