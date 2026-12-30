# Feature: Move remaining images to the minimal Node base

## Objective
- [ ] Move the shared API and the active mail mock to the pinned Node 26 bases.

## Scope / Guardrails
- [x] Use the designated isolated worktree and host-side static checks.
- [ ] Build and qualify the images in GitHub CI after conductor handoff.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/Dockerfile`
  - `apps/artifact-content/src/index.ts`
  - `deploy/ci/idp-identity-sync/bundle-checks.mjs`
  - `deploy/ci/idp-identity-sync/import-job.tmpl.yaml`
  - `deploy/k8s/overlays/preprod/idp-identity-sync/cronjob.yaml`
  - `scripts/ci/base-images-allowlist.json`
  - `scripts/security/hono-node-server-image.sh`
  - `scripts/test-api-image-canonical.sh`
  - `scripts/test-artifact-content-image.sh`, `scripts/instance/check-image.mjs`
  - `tools/scw-tem-mock/Dockerfile`
- **Forbidden Paths (must not change in this branch)**:
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record the reason, impact and rollback for each exception here before editing.

## Feedback Loop
- [x] BR3012-EX1 covers the Makefile runtime, seed and network checks plus API and IdP Compose probes. These commands must work in the shell-free runtime. Revert them with the API compatibility changes if needed.

## AI Flaky tests
- [ ] Record any GitHub CI failures after handoff.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** with independently revertible image transitions.
- [ ] **Multi-branch**

## UAT Management (in orchestration context)
- [ ] Qualify the candidate GitHub image digest in preproduction.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify the existing worktree and branch with the host harness.
  - [x] Trace image consumers and the current base pins.
- [x] **Lot 1 — Mail mock**
  - [x] Pin both Dockerfile stages and retire the superseded exception.
  - [ ] In GitHub CI, run the Compose-backed E2E mail flow through MailDev.
- [ ] **Lot 2 — Shared API and toolbox**
  - [x] Use Node for the API and IdP health probes, E2E seed and replica sync.
  - [x] Adapt the image checks to run with Node.
  - [x] Prepare the pinned toolbox binaries for the glibc build stage.
  - [x] Group the pinned Alpine npm repacks ahead of the base transition.
  - [x] Migrate the image stages and preserve the shared host and auth payloads.
  - [x] Preserve the Kubernetes API network check with a direct Node invocation.
  - [ ] Qualify the canonical image and toolbox in GitHub CI.
  - [ ] In preproduction, exercise Pages, Remote, OAuth, content and gateway routes.
- [x] **Lot 3 — Scheduler and product recipes**
  - [x] Document the Debian systemd exception for the CI-only scheduler.
  - [x] Confirm the standalone Pages recipe has no tracked build consumer and propose its retirement.
  - [x] Verify the Joint image's Remote base from the published manifest.
