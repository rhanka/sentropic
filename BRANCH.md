# Feature: Adopt Apache-2.0 (chore/apache-2.0)

## Objective

- Relicense first-party Sentropic material under Apache-2.0 and carry the required notices into npm packages.

## Scope / Guardrails

- Work in `tmp/apache` from `origin/main`.
- Limit changes to licensing metadata, notices, documentation, and the governance kit checksums.
- Preserve versions, dependency resolutions, runtime behavior, and upstream material.
- Use Make targets with `ENV` last. Keep the root dev workspace and desktop browser out of the work.
- Keep all changes uncommitted. Publishing, container runs, installs, and scope-check are outside this task.
- Use English for new text.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`, `LICENSE`, `NOTICE`, `README.md`
  - `**/package.json`, `**/package-lock.json` (first-party entries only)
  - `packages/*/LICENSE`, `packages/*/NOTICE`, `packages/*/README.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
  - `**/vendor/**`, `**/THIRD-PARTY-NOTICES.md`, upstream code and assets
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file), `.github/workflows/**`
  - `docs/governance/SHA256SUMS`, `.h2a/REPORT-APACHE.md`, `.h2a/APACHE-THIRD-PARTY.md`
- **Exception process**:
  - Record the exception ID, reason, impact, and rollback in the Feedback Loop before editing a conditional path.

## Feedback Loop

- [x] `BR01-EX1` — Refresh the two governance kit manifest hashes in `docs/governance/SHA256SUMS` to preserve delivery verification. Roll back with the kit manifest and lockfile.
- [x] `BR01-EX2` — Write the requested report and its licensing inventory in `.h2a/`. Both are documentation. Roll back by removing both files.
- [x] `BR01-EX3` — Preserve all versions per owner direction. Record CI consequences and the resulting release behavior. Any later release decision belongs in a separate change.

## AI Flaky tests

- [x] AI tests are outside the licensing-only validation.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [x] One worktree contains the coordinated license migration and static validation.

## UAT Management (in orchestration context)

- [x] No web, Chrome extension, or VS Code interaction changes require UAT.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch with Harness, audit manifests and upstream material, and declare scope exceptions.
- [x] **Lot 1 — License and notices**
  - [x] Use Apache's text for the root and package licenses. Add repository and npm notices.
  - [x] Update first-party license declarations, matching lock entries, and current README wording. Preserve upstream headers.
  - [x] Refresh the governance kit checksums for its two changed JSON files.
- [x] **Lot 2 — Final validation**
  - [x] Compare license bytes to Apache's text. Check manifests, lockfiles, notice inclusion, and unchanged versions.
  - [x] Record CI findings, upstream material, and commit slices. API, UI, and E2E runtime tests are outside this static task.
