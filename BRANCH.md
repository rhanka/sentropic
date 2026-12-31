# feat(pages): serve public pages on verified owner domains

## Objective
- [x] Serve public pages on verified domains, with owner-only DNS tools and route reconciliation.

## Scope / Guardrails
- [x] Use tmp/remote-attach on feat/pages-own-names based on ed35b728dd. Use cluster-mesh 0.57.0 unchanged.
- [x] Use bounded single-file Node tests locally and GitHub for PostgreSQL. Keep deployment disabled by default.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `apps/instance/**`
  - [x] `apps/joint/src/config.ts`
  - [x] `api/Dockerfile`
  - [x] `package-lock.json` for the existing Pages dependency pin
  - [x] `packages/pages/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`, `packages/cluster-mesh/**`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/**` requires a recorded scope exception.

## Feedback Loop
- [x] Use the existing Pages migration job and runtime database role.
- [x] Names of the platform are refused.

## AI Flaky tests
- [x] Use deterministic fixtures with no AI provider.

## Orchestration Mode (AI-selected)
- [x] Single branch and one draft pull request.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Verify baseline, scope and package exports**
- [x] **Lot 1 — Validate hosts and options in instance.test.ts and pages-options.test.ts**
- [x] **Lot 2 — Reuse the public decision and test host isolation in pages-domain-router.test.ts**
  - [x] Recheck the domain holder before returning bytes and on retry.
- [x] **Lot 3 — Install the register and test tools, owners and claims in own-domain-tools.test.ts**
  - [x] Name malformed arguments and show the CNAME to restore in French and English.
  - [x] Exercise concurrent proofs through both MCP calls against the PostgreSQL register in GitHub.
- [x] **Lot 4 — Reconcile routes and test withdrawal in own-domains.test.ts and render.test.mjs**
  - [x] Use the instance domain policy for both routing and registration. Cover both tiers in render.test.mjs.
  - [x] Isolate failed checks and bound reconciliation work in own-domains.test.ts.
  - [x] Require consecutive empty reads and evidence of ended claims before removing the last routes.
- [ ] **Lot 5 — Publish a draft and check the GitHub Pages and PostgreSQL jobs**
  - [x] Run the focused Pages router, options, MCP, reconciliation, instance host and renderer tests.
  - [ ] Verify the Pages PostgreSQL lane exercises the packaged register through the Pages runtime role in public-pages-migration.test.ts.
  - [ ] Trial a preproduction domain after release validation and operator setup.
