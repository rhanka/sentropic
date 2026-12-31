# Feature: Browser plugin for online AI sessions

## Objective
One plugin for Edge and Chrome that lists, reads, writes, follows, stops and resumes the owner's conversations on Copilot, ChatGPT, Gemini, Claude and Vibe, and comments pages. Usable on Saturday 2 January 2027 at noon.

## Scope / Guardrails
- Make-only workflow; `ENV` last. All text in English, except the visible texts in French and English.
- No cookie, token or password read. No outside address contacted. Named sites only, each turned on by the owner.
- Commits of 150 lines at most.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `apps/web-sessions/**`
  - [x] `packages/llm-mesh/src/sessions/**`, `packages/llm-mesh/tests/sessions/**`
  - [x] `packages/llm-mesh/package.json`, `packages/llm-mesh/CHANGELOG.md`, `package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `ui/chrome-ext/**`
- [x] **Conditional Paths**:
  - [x] `.github/workflows/web-sessions.yml` (BR-WS-EX1, BR00w-EX1)

## Feedback Loop
- [x] `BR-WS-EX1`: new file `.github/workflows/web-sessions.yml`; reason: the plugin needs its own checks in a real Chromium; impact: one job, only for its paths; rollback: delete the file.
- [x] `BR00w-EX1` is the harness-compatible ID for BR-WS-EX1. The same workflow checks and uploads the candidate. Restore the prior artifact path and name to roll back the workflow update.

## Plan / Todo (lot-based)
- [x] **P0**: contract types, installable small plugin, "Save the page structure", archive.
  - [x] A1
  - [x] A2
  - [x] B1
  - [x] B2
- [ ] **P1**: Copilot alone on the whole path.
  - [x] A3 recipe validation and fingerprint
  - [ ] A3 Copilot recipe from the owner-supplied structure
  - [x] A4
  - [x] A5
  - [x] A6
  - [x] A7
  - [x] A8
  - [x] B3
  - [x] B4
  - [x] B5
  - [x] B6
  - [x] B7
  - [x] B8
- [ ] **1.0.0**: the four other sites one by one, comments, rules, installation page.
  - [x] A9
  - [x] A10
  - [x] A11
  - [x] B9
  - [x] B10
  - [x] B11
- [ ] **Final gates**: `validate-web-sessions`, `validate-llm-mesh`, review by another model family, owner's trial.
  - [x] Apply the P1 follow-up corrections with synthetic regressions.
  - [x] Add the five-site Chromium trial to the candidate workflow.
  - [x] Package 0.9.1 with the installation guide, permissions and checksums.
  - [x] Apply the 0.9.1 review corrections and prepare the 0.9.2 candidate.
  - [x] Pass the GitHub Chromium trial.
  - [x] Apply the 0.9.2 review corrections and prepare the 0.9.3 candidate.
  - [x] Apply the 0.9.3 review corrections and prepare the 0.9.4 candidate.
