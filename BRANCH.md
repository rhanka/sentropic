# fix(remote): redirect to login only on a definite 401 from the session probe

## Objective
- [x] Stop the /auth/login loop when the shell session probe fails transiently with a valid cookie.

## Scope / Guardrails
- [x] Isolate fix/remote-shell-session-loop in tmp/clones/remote-fu with test-remote-fu and ports 9598 / 5898 / 1598.
- [x] Use Make with ENV last. Keep server 302/401 behaviour and CSP unchanged. No cluster or merge.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/ui/shell/app.ts`
  - `packages/remote/tests/live-shell-ui.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/remote/package.json`
  - `.github/workflows/**`

## Feedback Loop
- [x] No scope exception.

## AI Flaky tests
- [x] No exceptions or increased timeouts.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for Remote.

## UAT Management
- [ ] Not required: shell behaviour is covered in live-shell-ui.test.ts.

## Plan / Todo (lot-based)
- [x] Lot 0 — Check branch, read probeSession and the reconnect re-probe. Private package exempt from enforce-package-bump.
- [ ] Lot 1 — Classify the probe as ok / 401 / unavailable, show an FR/EN retry message on unavailable, and guard one redirect per page load.
- [ ] Lot 2 — Cover 401, 503, network error, repeated failures and reconnect re-probe in live-shell-ui.test.ts.
- [ ] Lot 3 — Run typecheck, lint, build and the full Remote suite. Watch the required CI. Leave the merge to the conductor.
