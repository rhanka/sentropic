# fix(prod): promote the verified API and IdP image for Pages OAuth

## Objective
- [x] Prepare the production image promotion for Pages discovery on auth.sent-tech.ca.
- [x] Leave the merge and production rollout to the conductor after owner approval.

## Scope / Guardrails
- [x] Work in tmp/prod-as on fix/prod-as with ports 9991/6191/1991 and ENV=test-prod-as.
- [x] Keep artifact-content, UI, Postgres, the export schedule, application code and migrations unchanged.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `Makefile`
  - `deploy/ci/pages-prod/**`
  - `scripts/ci/pages-prod.test.mjs`
  - `deploy/k8s/overlays/prod/kustomization.yaml`
  - `deploy/k8s/overlays/prod/idp-identity-sync/cronjob.yaml`
  - `deploy/ci/preprod-a4/bundle.selftest.mjs`
  - `deploy/ci/artifact-content/bundle.selftest.mjs`
  - `deploy/ci/idp-identity-sync/bundle-checks.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] Record rationale, impact and rollback under BRAS-EXn before exceptions.

## Release evidence
- [x] [Main run 50265655011](https://github.com/rhanka/sentropic/actions/runs/50265655011) passed at `f8ff38e8bc11d2e0ec4744499928b3edbeef1a7f`. The [release receipt](https://github.com/rhanka/sentropic/actions/runs/50265655011/artifacts/17214055338) records tested tree `464089c60b63608dc80ad7ca1afaef9c96ff3365`, qualification run 50230768749 and published tag `1d449a`.
- [x] [API publication receipt](https://github.com/rhanka/sentropic/actions/runs/50265655011/artifacts/17213176749) and [publish-api-image](https://github.com/rhanka/sentropic/actions/runs/50265655011/job/155039310061) agree on `ghcr.io/rhanka/sentropic-api@sha256:d608d5a0b101b4fc2891d428e771635dd31d5871fdbeab2b22f625cdd23e50d5`.
- [x] [deploy-preprod](https://github.com/rhanka/sentropic/actions/runs/50265655011/job/155041590068) verified the digest and rolled out both deployments. On 2026-12-18 preprod advertised `pages:artifacts:read` and `pages:artifacts:write` with and without `?client_id=h2a-cli`. Prod lacked both scopes required by Pages.

## Feedback Loop
- [x] BR1263-EX1 — Allow Makefile to expose a sequenced rollout, offline recovery and local tests. Existing deploy cannot hold IdP through API migrations. Impact is limited to explicit new targets and their validation. Revert the targets and helpers to withdraw the procedure and keep production on hold.
- [x] API_VERSION hashes all of api/ and production copies the source tree. Insert the checkout-only guard into the resume transaction without editing api/src.
- [x] The legacy deployment target applies prod-a4 in sentropic. It also reconciles unrelated objects and removes obsolete maildev resources.
- [x] The previous pin comes from Git. Confirm the live OVH images and backup before applying.
- [x] The API runs public 0049–0051 and control 0024–0025 if pending. Capture the existing h2a-cli scopes and audiences privately first.
- [x] Control 0025 replaces both arrays only for a subject-restricted h2a-cli with nonempty resources in a single known tier. Verify registration separately if skipped.
- [x] Use k8s-deploy-pages-sequenced after k8s-pgbackup-now and private verification of the app object. Hold IdP until API health and all eleven receipts pass.
- [x] The old 405a2759 binary rejects artifact receipts 0009–0014. With separate DB authorization and all writers fenced, run k8s-pages-image-rollback before reverting images if those receipts landed. Run k8s-pages-image-resume before the next upgrade. Keep schema and data. Never run the raw resume script. No production operation authorized here.

## AI Flaky tests
- [x] No AI tests or waivers requested.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for one image promotion.

## UAT Management (in orchestration context)
- [x] Verify both Pages scopes in public and client-specific preprod discovery. Production verification follows the approved deployment.

## Plan / Todo (lot-based)
- [x] Lot 0 — Confirm the prod-a4 overlay and the required export runner coupling.
- [x] Lot 1 — Verify the main publication, release receipt, deployed digest and preprod AS. Pin api, auth-idp and the suspended export runner.
- [x] Lot 2 — Update the three bundle expectations and run test-idp-sync-selftest, test-artifact-content-manifests and test-preprod-a4.
- [x] Compare rendered prod-a4 with main. Only three image lines change.
- [x] All five required checks and validate-idp-sync passed on [02916b026](https://github.com/rhanka/sentropic/actions/runs/50282137883). Recheck the final head.
- [x] Lot 3 — Verify Hydrogen findings and authorize the narrow Makefile exception.
- [x] Lot 4 — Validate exact journal entries and guard offline image resume against repeats.
- [x] Lot 5 — Require a verified manual backup, hold IdP, check locks and wait for healthy migrated API before promoting IdP and export.
- [x] Lot 6 — Rehearse guarded rollback, resume and repeat refusal with test-pages-prod-recovery.
- [x] Lot 7 — Exercise scripts/ci/pages-prod.test.mjs with simulated kubectl, backup and health checks.
- [x] [validate-idp-sync](https://github.com/rhanka/sentropic/actions/runs/50271686836/job/155059946715) passed all manifest, operator, SQL, restore and receipt gates. Local container signal restrictions required a separate serial run with an isolated home and kubectl 1.35.0 (327 passed).
