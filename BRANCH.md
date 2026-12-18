# feat(remote): design-system app shell with session side panel and empty state

## Objective
- [x] Replace the logged-in Remote interface with Entropic AppChrome, a session list and a terminal panel.

## Scope / Guardrails
- [x] Track PR #1270 through 52b765ad5. Target main and integrate after #1270.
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
- [x] Reconcile the #1270 retry cleanup with the AppChrome resize listener on logout and disposal.
- [x] Use the published React package’s static stylesheet, whose Entropic dependency matches 0.11.0. Elements 0.23.0 exposes standalone chart and dossier shells.

## AI Flaky tests
- [x] No AI providers are used by the Remote UI checks.

## Orchestration Mode (AI-selected)
- [x] Mono-branch in the isolated Remote lane.

## UAT Management (in orchestration context)
- [x] Verify the workstation instructions and session list at desktop and mobile widths.
- [x] Select and close a session from the keyboard and verify the terminal actions.

## Plan / Todo (lot-based)
- [x] Keep the updated desktop proofs on the PR only.
- [x] Check the French header at 769 px and keep long account names from pushing controls off screen.
- [x] Reference the capture commit in the PR and exclude the PNG files from the product tree.
- [x] Use the IdP mark, Entropic, local Inter and the published AppShell, NavShell and AppChrome styles.
- [x] Keep internal session identifiers out of the DOM and preserve keyboard focus across updates.
- [x] Display the bilingual enrolment steps and the copy action when no workstation is connected.
- [x] Mount xterm in `#main-panel` with the inverse surface and text tokens and the CodeSnippet font. The conversation view remains a separate lot.
- [x] Build Remote and run the standalone and workspace suites. Verify the same packed consumer using the local contracts and cluster-mesh candidates.
- [x] Pass the 92 focused tests in live-shell-ui, catalogue-ui, terminal-ui, terminal-csp, step-up-ui, step-up-connection, step-up-recovery-ui and relocation-equivalence.
- [x] Run Chromium at 1366 × 850 and 390 × 844 against the built shell under the product CSP, with synthetic identity, catalogue and PTY frames. Verify copy, keyboard selection, close, focus return and the browser gate’s terminal layout assertions.
- [x] Keep the private Remote package version unchanged.
- [ ] Verify the five required GitHub checks before handoff. Merge after #1270 with conductor approval.

## Browser captures

![Desktop session list and inverted terminal](https://raw.githubusercontent.com/rhanka/sentropic/c7c756f370b058c2618169de44f37d751d8fdd88/packages/remote/docs/shell/desktop-terminal.png)

![Desktop workstation setup](https://raw.githubusercontent.com/rhanka/sentropic/c7c756f370b058c2618169de44f37d751d8fdd88/packages/remote/docs/shell/desktop-empty.png)

![Mobile setup in French](https://raw.githubusercontent.com/rhanka/sentropic/edb4ca940d23303f9e4bb661e85dc396f7aa65cd/packages/remote/docs/shell/mobile-empty-fr.png)

![Mobile session selection](https://raw.githubusercontent.com/rhanka/sentropic/edb4ca940d23303f9e4bb661e85dc396f7aa65cd/packages/remote/docs/shell/mobile-sessions.png)

![Mobile terminal and key bar](https://raw.githubusercontent.com/rhanka/sentropic/edb4ca940d23303f9e4bb661e85dc396f7aa65cd/packages/remote/docs/shell/mobile-terminal.png)
