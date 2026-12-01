# Feature: chat-ui pane resize (owner 30 % rule)

## Objective
Apply the owner 30 % rule to the chat-ui portfolio pane: Decisions/Tracking zone defaults to 30 % of pane height, resizable by drag and keyboard between 20 % and 50 %, proportion remembered per user with safe fallback, in rail, bounded drawer and fullscreen.

## Scope / Guardrails
- Scope limited to `packages/chat-ui` pane module, its tests, and its version bump.
- No migration, no API change, no host `ui/` change, no e2e change.
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in isolated worktree `tmp/chatui-pane-resize`.
- Automated test campaigns run on dedicated environments (`ENV=test-chatui-pane-resize`), never on root `dev`.
- UAT qualification branch/worktree must be commit-identical with the branch under qualification (same HEAD SHA; no extra commits before sign-off).
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English, except French UI strings matching the existing pane locale.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/chat-ui/src/pane/**`
  - `packages/chat-ui/tests/pane-*.test.ts`
  - `packages/chat-ui/tests/pane-*.dom.spec.ts`
  - `packages/chat-ui/tests/chat-conversation.spec.ts` (version pin only)
  - `packages/chat-ui/tests/documents-module.spec.ts` (version pin only)
  - `packages/chat-ui/tests/theme-css.spec.ts` (allowlist only)
  - `packages/chat-ui/package.json` (version bump only)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `ui/**`, `api/**`, `e2e/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- `decide` D1 (conductor): DS 0.56.0 AgentRow always renders its role span with an `agent` default, so role-less agents cannot use AgentRow without showing the banned placeholder. PaneTree renders a native disclosure row with a DS StatusDot tint for agents whose resolved role is null. Reversible by restoring the unconditional AgentRow row.
- `decide` D2 (conductor): the dynamic split travels as a `--pane-split` custom property on the pane root; the height formula, clamp and 30 fallback live in the component stylesheet. Tree, activity and separator carry no inline style.
- `decide` D3 (conductor): finished Tracking means `state === done|cancelled`; every other state (including absent) stays visible. Group label pins the owner wording `N faits ou annulés`.
- `decide` D4 (conductor): keyboard step is 5 points on Arrow keys, Home/End jump to 20/50. No terminal oracle exposes the step; reversible.
- `attention`: DS default role text `agent` still exists inside DS AgentRow for rows WITH a resolved role path (never rendered for null roles by D1).
- `decide` BR-RSZ-EX1 (conductor): touch conditional path `.github/workflows/ci.yml` (one line) to align the `qualify-chat-pair` UI_ARCHIVE pin with the 1.3.0 candidate tarball. Reason: the bump rule mandates the minor bump and CI addresses the packed candidate by exact tarball name; without alignment the qualify step fails on a missing file (precedent BR1096-EX3). Impact: CI-only, PR-scoped. Rollback: revert the one line.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single pane module, one package, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- UAT checkpoints are listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/chatui-pane-resize`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`~/src/sentropic`, `ENV=dev`).
  - Switch back to `tmp/chatui-pane-resize` after UAT.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Create isolated worktree `tmp/chatui-pane-resize` from `origin/main` (352fe0b0f6), branch `feat/chatui-pane-resize`, verify with `branch --show-current`.
  - [x] Confirm command style `make ... ENV=test-chatui-pane-resize` with `ENV` last; ports API_PORT=9798 UI_PORT=5998 MAILDEV_UI_PORT=1898.
  - [x] Confirm scope boundaries; no exception needed (no conditional path touched).
  - [x] Read DS 0.56.0 AgentRow/ScopePanel/NavShell APIs from the DS tag; record D1-D4.
- [x] **Lot 1 — RED failing tests**
  - [ ] `C/tests/pane-split.test.ts`: default 30, clamp 20/50, pointer fraction, persistence round-trip and safe fallback.
  - [ ] `C/tests/pane-chrome.dom.spec.ts`: 30 % stylesheet contract (fallback, clamp, independent scroll), separator ARIA, keyboard and pointer resize, persistence, no text markers.
  - [ ] `C/tests/pane-activity.dom.spec.ts`: done/cancelled hidden under `N faits ou annulés`, expandable.
  - [ ] `C/tests/pane-r4.test.ts` + `C/tests/pane-tree.dom.spec.ts`: `displayRole` null fallback, no `agent` placeholder in pane rows.
  - [ ] Lot gate: full RED run `make test-chat-ui ENV=test-chatui-pane-resize` + `make test-chat-ui-dom SCOPE=tests/pane-split.test.ts ENV=test-chatui-pane-resize` (last arg ENV), all new assertions fail for the right reason.
- [x] **Lot 2 — GREEN split and separator**
  - [ ] `C/src/pane/split.ts`: constants 30/20/50, clamp, pointer fraction, localStorage load/save with safe fallback.
  - [ ] `C/src/pane/PortfolioPane.svelte` + `.d.ts`: separator with role/aria/keyboard/pointer, `--pane-split` root property, stylesheet height with clamp and 30 fallback, clean separator with no overflow.
  - [ ] Lot gate: `make test-chat-ui ENV=test-chatui-pane-resize`, `make test-chat-ui-dom SCOPE=tests/pane-chrome.dom.spec.ts ENV=test-chatui-pane-resize`, `make typecheck-chat-ui ENV=test-chatui-pane-resize`.
- [x] **Lot 3 — GREEN Tracking grouping**
  - [ ] `C/src/pane/PaneActivity.svelte`: open tracks to ScopePanel, finished under expandable `N faits ou annulés` with DS Badge state tint.
  - [ ] Lot gate: `make test-chat-ui-dom SCOPE=tests/pane-activity.dom.spec.ts ENV=test-chatui-pane-resize`.
- [ ] **Lot 4 — GREEN role and tint**
  - [ ] `C/src/pane/types.ts`, `tree.ts`, `PaneTree.svelte`: real role or null, native row with DS StatusDot tint for unknown roles, zero `(?)`/`[ailleurs]`/`agent` placeholder text from the pane.
  - [ ] `C/tests/theme-css.spec.ts`: allowlist new pane hook classes only.
  - [ ] Lot gate: `make test-chat-ui ENV=test-chatui-pane-resize`, `make test-chat-ui-dom SCOPE=tests/pane-tree.dom.spec.ts ENV=test-chatui-pane-resize`.
- [x] **Lot 5 — Version, full gates, PR, CI**
  - [ ] Bump `C/package.json` minor (feature) after npm check; verify `> npm view` published version.
  - [ ] Full gates: `make test-chat-ui ENV=test-chatui-pane-resize`, `make test-chat-ui-dom ENV=test-chatui-pane-resize`, `make typecheck-chat-ui ENV=test-chatui-pane-resize`, `make lint-ui ENV=test-chatui-pane-resize` (if applicable), `make pack-chat-ui ENV=test-chatui-pane-resize`.
  - [ ] `make scope-check ENV=test-chatui-pane-resize` before every commit; `make down ENV=test-chatui-pane-resize` teardown.
  - [ ] One PR with this file as body, fully green CI, then merge-prep commit removing `BRANCH.md`; do not merge.
