# Feature: Memory host hooks (lots A3 and A4)

## Objective
Give Claude Code, codex, Muse, Vibe and agy one hook client that records the owner's words and the final answers of an enrolled folder, masks secrets and client names before anything leaves the hook, and attaches or detaches itself in each CLI configuration. OpenCode and later CLIs join through a generic adapter.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh` lots A3 and A4 of the memory plan (`PATH.md`, section "Changes after the owner's answers", then section 10).
- No migration, no service started, so no port.
- Make-only workflow, no direct Docker commands.
- Work happens in the clone `tmp/clones/memory-host-hooks`, `ENV=test-memory-host-hooks`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/memory-host/**`
  - `packages/cluster-mesh/tests/memory-host/**`
  - `packages/cluster-mesh/assets/memory-host/**`
  - `packages/cluster-mesh/src/live/protected-payload.ts`
  - `packages/cluster-mesh/tests/live-content-protection.spec.ts`
  - `packages/cluster-mesh/docs/memory-workstation.md`
  - `packages/cluster-mesh/README.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/workflows/**`
  - `packages/cluster-mesh/src/workstation/local/**`
  - `packages/cluster-mesh/package.json`
  - `package-lock.json`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `attention`: `src/memory-host/{wire,paths,registry,cli}.ts` belong to lane A1 and `src/workstation/local/**` to lane S1; this branch consumes them unchanged.
- `attention`: the package version, `files`, the exports and the `cluster-mesh` program belong to A5: `files` needs `assets/memory-host` and `docs/memory-workstation.md`.
- `attention`: not verified on a live session: the answer of a codex and of a Muse question box, and the OpenCode plugin.
- `attention`: when the memory module runs but refuses for a reason that does not pass by itself, such as `memory-mandate-expired`, the owner reads `Memory off: <reason>`, not `Memory is slow`.
- `attention`: agy 1.6.1, not verified: the answers to its question boxes and the mark of a sub-agent. The capture steps for the owner are in `docs/memory-workstation.md`.
- `attention`: the 1.8 s limit is a timer. It cannot cut a file operation that the disk holds: the limit of the CLI, 5 s or less, does.
- `attention`: `src/live/protected-payload.ts`, which the hook imports, loads `@sentropic/engram-live`, about 40 ms for each hook.

## AI Flaky tests
- N-A, no AI test in this branch.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: lots S1, A1, A2 and A3/A4 build in parallel, A5 integrates them.

## UAT Management (in orchestration context)
- **Multi-branch**: no UAT on sub-branches; the owner acceptance of section 12 of the plan runs after A5.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the plan and the installed hook contracts of the five CLIs.
  - [x] Confirm the clone, the branch and `ENV=test-memory-host-hooks`; no port.
  - [x] Confirm scope and guardrails.

- [x] **Lot 1 — A3, hook client and masking**
  - [x] Mask every secret match in `src/live/protected-payload.ts`.
  - [x] `hook/screen.ts`: secrets, private list of names, private key withheld, size limit.
  - [x] `hook/owner-text.ts`: keep what the owner typed, drop every automatic turn.
  - [x] `hook/session-state.ts`: start folder and scheduled prompts of a session, 0600, expired.
  - [x] `hook/index.ts`: table of adapters, enrolment before any call, retry for 500 ms, 2 s limit.
  - [x] `hook/{claude,codex,muse,vibe,agy,generic}.ts`: payload and reply of each CLI.
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-memory-host-hooks` + `make lint-cluster-mesh ENV=test-memory-host-hooks`
    - [x] **Package tests**: `make test-cluster-mesh SCOPE=tests/memory-host ENV=test-memory-host-hooks`
      - [x] New: `tests/memory-host/hook/{claude,codex,muse,vibe,agy,generic,owner-text,screen,session-state,not-enrolled}.spec.ts`
      - [x] Updated: `tests/live-content-protection.spec.ts`
    - [x] API, UI and E2E tests: N-A, no file under `api/`, `ui/` or `e2e/` changes.

- [x] **Lot 2 — A4, attach and detach**
  - [x] `attach/{index,claude,codex,muse,vibe,agy}.ts`: dry run, backup, own entries only.
  - [x] `docs/memory-workstation.md` and the engram version in `README.md`.
  - [x] After the five: `attach/opencode.ts` and `assets/memory-host/opencode-plugin.js`.
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-memory-host-hooks` + `make lint-cluster-mesh ENV=test-memory-host-hooks`
    - [x] New: `tests/memory-host/attach.spec.ts`, on sample home folders, and `tests/memory-host/hook/opencode.spec.ts`.
    - [x] API, UI and E2E tests: N-A.

- [x] **Lot 3 — Final validation**
  - [x] Merge the heads of `feat/memory-host-core` and `feat/mesh-local-service`, connect the hook to both.
  - [x] Typecheck, lint and all tests of `tests/memory-host`.
  - [x] `make down-volumes ENV=test-memory-host-hooks`
  - [x] Push the branch; no PR, A5 integrates.

- [x] **Lot 4 — Corrections after the assembly of the lanes**
  - [x] Merge the new heads of `feat/memory-host-core` and `feat/mesh-local-service`.
  - [x] The text of the owner leaves first; the recall does not wait for its reply.
  - [x] No block: read `status` on `control.sock`, then say slow, opening or off, to the owner and to the model.
  - [x] The recall is given only when a block came; each message of the owner asks again until then.
  - [x] The 1.8 s count from the start of the process, and the line still appears.
  - [x] `local-busy` is slow, not off, and is tried again; `degraded` is no longer a state.
  - [x] The count of masked passages includes the marks already in the text.
  - [x] Review of Muse Ember, `GO WITH CORRECTIONS`: F1, F2, F3, F6, F10 and the second half of F5; F7, F8, F9 and the plugin part of F12.
  - [x] Delta review, `GO WITH CORRECTIONS`: N1 to N6 with tests; N7, N8, F2 and F7 in the documentation.
    - [x] Updated: `tests/memory-host/hook/{screen,owner-text,opencode,kept-text}.spec.ts`; new: `tests/memory-host/attach-sync.spec.ts`
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh ENV=test-memory-host-hooks` + `make lint-cluster-mesh ENV=test-memory-host-hooks`
    - [x] Updated: `tests/memory-host/hook/{program,agy,claude,codex,muse,vibe,generic,opencode,screen,not-enrolled}.spec.ts`
    - [x] New: `tests/memory-host/hook/kept-text.spec.ts`
    - [x] `make down-volumes ENV=test-memory-host-hooks` and push.
