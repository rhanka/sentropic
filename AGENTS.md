# AI Assistant Bootstrap

Read `rules/MASTER.md` before any action. It contains the consolidated project rules.

## Mandatory read order
1. `rules/MASTER.md` — consolidated rules (always)
2. `rules/workflow.md` — development process (when working on branches/plans)
3. `rules/subagents.md` — sub-agent contract (when launching agents)
4. Domain rules loaded conditionally by file path (see `rules/` directory)

## Quick reference
- All commands via `make` targets only (no direct docker/npm)
- `ENV=<env>` always last argument in make commands
- Branch work in `tmp/<slug>` worktrees, never on root
- Tests on `ENV=test-*` or `ENV=e2e-*`, never `ENV=dev`
- Atomic commits (~150 lines max between commits)

## Scope & branch discipline — use `harness` (mandatory)
- Verify branch and scope MECHANICALLY with `@sentropic/harness`; never hand-check
  and never use generic verification skills for this:
  - `make scope-check` — local changes (staged+unstaged) vs the branch `BRANCH.md`
  - `harness check scope|branch ...` — host CLI, installed like the other @sentropic CLIs: `npm i -g @sentropic/harness`
- Run `make scope-check` before every commit; `harness check branch` before any work
  on a worktree. These supersede overlapping generic agent skills for scope/branch checks.

## npm Trusted Publishers (owner rule, 16/12/2026)

The conductor of this repo configures the npm Trusted Publishers of ALL packages published from this repo, including future ones: add, edit and delete, in the owner's Chrome (CDP 9222), clicks included (« Add trusted publisher » / « Set up connection », « Save changes »). The owner only touches the 2FA security key; never ask the owner to click.
Fields: GitHub Actions, organization `rhanka`, repository = this repo, workflow file = this repo's publish workflow, environment empty unless the workflow declares one.
Owner verbatims: « tu as le mandat pour le faire pour TOUS les paquets y compris futurs du repo comme TOUS les conductors » ; « je fais que le 2FA et c'est la méthode depuis 12 mois ».
This rule is specific to repos that publish npm packages; it is not part of the generic h2a harness.
Method that works: add the new publisher ("Add trusted publisher" / "Set up connection"), then delete the old one; an "Edit" + "Save changes" is lost after the 2FA prompt. Open the key prompt with a trusted click on "Use security key".
