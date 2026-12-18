# fix(images): pin Alpine 3.24 BusyBox 1.37.0-r35 for UI and E2E

## Objective
- [x] Unblock image publication after [the UI gate on main](https://github.com/rhanka/sentropic/actions/runs/50196143615/job/154857578846) rejected CVE-2026-124747 in three r34 packages.

## Scope / Guardrails
- [x] Use tmp/prod-as-busybox with ports 9991/6191/1991 and ENV=test-prod-as.
- [x] Keep the Alpine 3.23 API pins, image bases and security policy unchanged. No deployment or risk exception.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `ui/Dockerfile`
  - `e2e/Dockerfile`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.security/**`
  - `api/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Require rationale, impact and rollback under BRAS-EXn before exceptions.

## Feedback Loop
- [x] Alpine 3.24 x86_64 main currently serves r35 for busybox, busybox-binsh and ssl_client. Alpine 3.23 serves r34.
- [x] A revert would restore the rejected packages and block publication again.

## AI Flaky tests
- [x] No AI test waiver.

## Orchestration Mode (AI-selected)
- [x] Separate prerequisite PR for the image builds. Keep the production overlay promotion independent.

## UAT Management (in orchestration context)
- [x] No user interface change. Validate built images in CI.

## Plan / Todo (lot-based)
- [x] Lot 0 — Match the UI gate findings and the UI and E2E image pins against the Alpine stable indexes.
- [x] Lot 1 — Move the three packages together on both 3.24 images and check the canonical tags.
- [ ] Lot 2 — Verify image builds, browser qualification and container compliance in CI before conductor merge.
