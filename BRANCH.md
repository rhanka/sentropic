# fix(ui): run nginx without BusyBox or a shell

## Objective
- [x] Serve the production bundle as non-root nginx without the BusyBox packages or shell entrypoint.

## Scope / Guardrails
- [x] Use make in tmp/ui-no-busybox with ports 9492/5792/1492 and ENV=test-cve-busybox last.
- [x] Preserve the container gate and leave the merge to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `ui/Dockerfile`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] Require a BRxx-EXn entry with reason, impact and rollback before changing restricted paths.

## Feedback Loop
- [x] Based on #1259 (be4a1b781) for the Alpine 3.24 E2E r35 pin. Only the UI runtime changes on top.
- [x] Verified non-root nginx -t, HTTP 200 and 404, asset caching, API, memory and discovery proxying to a test upstream and clean shutdown.
- [x] Trivy found seven Alpine packages and zero HIGH or CRITICAL findings in the saved image. The nginx binary comes from the digest-pinned stage, outside the runtime APK inventory.
- [x] Kubernetes probes GET / on port 5173. Compose waits for API health. No UI command needs wget.

## Orchestration Mode
- [x] Multi-branch with separate exception and runtime PRs.

## Plan / Todo (lot-based)
- [x] Trace the entrypoint, ui/nginx/default.conf, Compose overrides and deploy/k8s/base/40-ui.yaml.
- [x] Keep nginx, its dependencies and package records in a scratch stage and preserve static assets and proxy routes.
- [ ] Confirm smoke, E2E and required checks in CI.
