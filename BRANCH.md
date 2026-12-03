# Feature: Renew tar 7.x vulnerability exceptions

## Objective

Renew the live tar 7.x exceptions through 2027-01-13 with a one-month fix goal. Remove the two stale 7.5.22 container entries and register CVE-2026-140230 and CVE-2026-140231 where the security gates report them.

## Scope / Guardrails

- Develop in `tmp/sec-tar-renew` on `fix/sec-tar-renew-2027-01`.
- Run security gates via Make with `ENV=test-sec-tar-renew` last.
- Keep tar exceptions in `planned_mitigation` / `accepted_temporary`.
- Reopen the mitigation when npm 12.x bundles tar >= 8.0.5.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `.security/vulnerability-register.yaml`
  - `BRANCH.md`
  - `.github/workflows/ci.yml`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `e2e/Dockerfile`
  - `spec/SPEC_STUDY_CI_CD_TEN_MINUTES.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `**/Dockerfile*` (except `e2e/Dockerfile`, BR-EX2)
  - `**/*lock*.json`
  - `.track/**`
  - All other paths outside the allowed list
- **Conditional Paths**:
  - None
- **Exception process**:
  - Record any approved exception in the Feedback Loop before editing.

## Feedback Loop

- [x] Owner approved the renewal, stale entry removal, and new advisory registration on 2026-12-03.
- [x] BR-EX1 — Add the exact vulnerability register path to the global CI filter and cover it in the workflow test. Reason: the previous filter omitted the full integration and container scan jobs for register-only changes. Impact: these changes run the existing global CI jobs. Rollback: revert the filter entry and its regression test together.
- [x] BR-EX2 — Fold the reviewed ffmpeg 8.1.4-r0 pin of PR #1120 (commit 0e4eb538c4) into this branch. Reason: PR #1120 fails on the tar findings this branch accepts, and this branch fails on the ffmpeg findings PR #1120 fixes; neither can go green alone. Impact: `e2e/Dockerfile` and one spec line, identical to 0e4eb538c4 (Astra review APPROVE); PR #1120 is closed as superseded. Rollback: revert this commit and reopen PR #1120.

## Orchestration Mode (AI-selected)

- [x] Mono-branch with one final validation cycle.

## Plan / Todo (lot-based)

- [x] Confirm branch and audit each inherited register change against the brief.
- [x] Remove the two stale container entries for CVE-2026-140252 on tar 7.5.22.
- [x] Renew 16 e2e container exceptions.
- [x] Renew 16 api-tool container exceptions.
- [x] Renew 17 e2e npm-toolchain exceptions.
- [x] Renew 17 CI catalog exceptions.
- [x] Register the two new advisories where reported.
- [x] Pin ffmpeg 8.1.4-r0 in the e2e test image (from PR #1120, BR-EX2).
- [x] Verify register-only CI dispatch with `make test-publishable-manifests SCOPE=scripts/ci/publishable-ci-wiring.test.mjs ENV=test-sec-tar-renew`.
- [ ] Pass `make scope-check`.
- [ ] Pass `make test-e2e-security-container ENV=test-sec-tar-renew`.
- [ ] Pass `make test-api-tool-security-container ENV=test-sec-tar-renew`.
- [ ] Pass `make test-security-sca-gate ENV=test-sec-tar-renew`.
- [ ] Verify CI on the PR.
- [ ] Remove `BRANCH.md` at merge preparation.
