# feat(remote): design-system app shell with session side panel and empty state

## Objective
- [x] Replace the logged-in Remote interface with Entropic AppChrome, a session list and a terminal panel.

## Scope / Guardrails
- [x] Start at PR #1270 (6afd46cb1). Target main and integrate after #1270.
- [x] Use an isolated test lane with API 9601, UI 5901, Maildev 1601 and ENV=test-remote-l1.
- [x] Keep the existing probe, server redirects, CSP, terminal stream and control contract.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/**`
  - `package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - [x] BR1270-EX1. Refresh root lock metadata for Remote’s CSS-only design-system dependency. Workspace CI installs from this lock. Revert the lock with the dependency.

## Feedback Loop
- [x] Use the published React package’s static stylesheet, whose Entropic dependency matches 0.11.0. Elements 0.23.0 exposes standalone chart and dossier shells.

## AI Flaky tests
- [x] No AI providers are used by the Remote UI checks.

## Orchestration Mode (AI-selected)
- [x] Mono-branch in the isolated Remote lane.

## UAT Management (in orchestration context)
- [x] Verify the workstation instructions and session list at desktop and mobile widths.
- [x] Select and close a session from the keyboard and verify the terminal actions.

## Plan / Todo (lot-based)
- [x] Capture the built shell in Chromium with synthetic session and terminal frames at 1366 and 390 px.
- [x] Verify AppChrome, clipboard feedback, keyboard focus, terminal contrast, font and bottom row in the browser.
- [x] Switch main controls between French and English without remounting the terminal.
- [x] Fit all terminal keys at 390 px and retain the state of unavailable sessions.
- [x] Keep session IDs out of the DOM and use NavShell to keep mobile setup actions visible.
- [x] Group DS navigation rows by workstation and preserve keyboard focus across catalogue updates.
- [x] Distinguish disconnected, unlinked and linked workstations with localized instructions and clipboard feedback.
- [x] Complete AppChrome with the IdP mark, language switch, account and stop and sign-out actions.
- [x] Use Entropic inverse colours and CodeSnippet typography in xterm, with DS controls.
- [x] Check the local CSS and font assets against the strict CSP.
- [x] Remove custom component styles and use the DS empty state for verification.
- [x] Wire self-hosted design-system CSS and Entropic into the application shell.
- [x] Render keyboard-selectable sessions, the bilingual empty state, and the terminal in the main-panel slot.
- [x] Run live-shell-ui, catalogue-ui, terminal-ui, terminal-csp and step-up UI checks.
- [ ] Verify the image/browser harness and attach desktop and mobile captures.
- [x] Keep the Remote package version. The package is private.
- [ ] Push, verify the five required checks and hand off to the conductor.
