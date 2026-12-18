# fix(security): time-box CVE-2026-124747 for the r34 UI and E2E images

## Objective
- [x] Limit acceptance to the six HIGH findings in UI job 154857578846 and E2E image d96e2a through 2026-12-24 UTC.

## Scope / Guardrails
- [x] Use make in tmp/cve-exception with ports 9492/5792/1492 and ENV=test-cve-busybox last.
- [x] Preserve the container gate and leave the merge to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.security/vulnerability-register.yaml`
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
- [x] Alpine 3.24 lists r35. Revisit now for rebuilds. API, API tool and E2E passed on run 50196143615.
- [x] Re-scanning the exact E2E image reused by CI rejected only the three BusyBox r34 findings. No FTP resume is used by the Playwright suite.

## Orchestration Mode
- [x] Multi-branch with separate exception and runtime PRs.

## Plan / Todo (lot-based)
- [x] Reproduce the three failures with scripts/security/security-parser.sh and security-compliance.sh on the CI artifact.
- [x] Register exact package versions with expiry and owner, then replay the scan and run scripts/security/security-parser-test.sh.
- [ ] Confirm UI and sibling container jobs and five required checks.
