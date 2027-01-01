# Feature: stp, the owner's command line tool: assembly (`feat/stp-cli`)

## Objective
Join the session, the face and the hands of `stp` in one program, `cluster-mesh-stp`, and give the owner a private trial folder where it answers on a real model.

## Scope / Guardrails
- Lane L4 of the design `.tmp/rv/stp-cli/DESIGN.md`; merges `feat/stp-session`, `feat/stp-face` and `feat/stp-hands` without rewrite.
- Make-only workflow, no direct Docker commands. `ENV=test-stp-trial` last in every command; one container group at a time.
- Real model calls: Mistral only, a few short ones, through a private gateway that is stopped at the end.
- Harmless programs only in tests of commands. No system command.
- Nothing of the workstation changes outside `~/.local/share/sentropic/stp-trial/`. Tests use a private HOME.
- Commits of at most 150 changed lines; no attribution trailer; no force-push; no pull request, no merge into main, no publication.
- No Python, no new image, no new dependency. All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/{src,tests}/**` (from `feat/stp-session`)
  - `packages/cluster-mesh/src/workstation/agent-terminal/**`
  - `packages/cluster-mesh/tests/workstation/agent-terminal/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/tests/storage/cold-workspace.sh`, `packages/cluster-mesh/qualification/workstation/agent-terminal/**` (BR1340-EX5)
  - `package-lock.json` (through the make targets of the repository)
  - `packages/cluster-mesh/src/workstation/lane-pilot/**`, `packages/cluster-mesh/tests/workstation/lane-pilot-policy.spec.ts`, `packages/cluster-mesh/README.md` (lot C)
  - `packages/llm-mesh/{src,tests}/**`, `packages/llm-mesh/README.md`, `packages/llm-gateway/{src,tests}/**`, `packages/cluster-mesh/src/{shared,workstation/host-profiles,workstation/local/h2a/runtime/mcp}/**`, `packages/cluster-mesh/CHANGELOG.md` (lot 1 of `.tmp/rv/stp-mesh/DESIGN.md`: one engine, our bash, models through llm-mesh only)
  - `packages/chat-core/src/**`, `packages/chat-core/tests/**`
  - `packages/cluster-mesh/src/shared/**`, `packages/cluster-mesh/src/workstation/host-profiles/**`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/**`
  - `packages/cluster-mesh/tests/workstation/host-profiles.spec.ts`
  - `packages/llm-mesh/src/**`, `packages/llm-mesh/tests/**`, `packages/llm-gateway/src/**`, `packages/llm-gateway/tests/**`
  - `scripts/ci/ci-dag.test.mjs`, `scripts/ci/ci-expected-results.test.mjs`, `scripts/ci/package-qualification-dag.test.mjs` (BR1340-EX5)
  - `Makefile`, `.github/workflows/ci.yml`, `scripts/ci/package-candidate.mjs`, `scripts/ci/package-candidate.test.mjs`, `scripts/ci/tested-tree.test.mjs`, `scripts/ci/publishable-ci-wiring.test.mjs` (BR1340-EX1)
  - `api/package-lock.json`, `ui/package-lock.json`, `packages/chat-core/package.json`, `packages/chat-core/CHANGELOG.md`, `packages/remote/package.json` (BR1340-EX1)
  - `packages/llm-mesh/package.json`, `packages/llm-mesh/CHANGELOG.md`, `packages/llm-gateway/package.json`, `packages/llm-gateway/CHANGELOG.md` (BR1340-EX1)
  - `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json`, `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/src/modules/catalog.ts`, `packages/cluster-mesh/tests/modules/registry.spec.ts`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` (BR1340-EX1)
  - `packages/cluster-mesh/packaging.mk`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`, `packages/cluster-mesh/tests/packaging/prepare.sh`, `packages/cluster-mesh/tests/packaging/stp-chat-core.spec.ts`, `packages/cluster-mesh/tests/packaging/lock-integrity.spec.ts`, `packages/cluster-mesh/tests/packaging/check-lock-integrity.mjs` (BR1340-EX1)
  - `api/tests/unit/gateway-package-version.test.ts`, `packages/cluster-mesh/tests/fixtures/train.ts`, `packages/remote/Makefile`, `.h2a/REPORT-STP-CI-FIX.md` (BR1340-EX2)
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (`STPA-EX1`)
  - `scripts/ci/package-candidate.mjs` and its test (`STPA-EX2`)
  - `api/package-lock.json`, `ui/package-lock.json`, `packages/{chat-core,remote}/package.json`, `packages/{chat-core,cluster-mesh}/CHANGELOG.md`, `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`, fixture `selected/package.json`: version references only (`STPA-EX3`)
  - `packages/cluster-mesh/src/modules/catalog.ts` (range of the comments leaf), `packages/cluster-mesh/tests/modules/registry.spec.ts`, `packages/cluster-mesh/packaging.mk`, `packages/cluster-mesh/tests/packaging/{prepare.sh,stp-chat-core.spec.ts}` (`STPA-EX5`)
- **Exception process**: `STPA-EXn`, declared in `## Feedback Loop` with reason, impact and rollback before use.

## Feedback Loop
- [x] Stop the 30 seconds of stp Bash during the question, save a folder that one script removes and makes again, and name sizes and lost executable modes. Rollback: revert the two commits together.
- [x] Save up to 32 stp Bash changes per call after one check of all of them, with one question under `--ask`. Rollback: revert the stp Bash write commits together.
- [x] Preserve Bash refusal messages, error codes and numeric exit statuses through the shell port.
- [x] Report memory recording only after a confirmed write and downgrade after a failed write.
- [x] Track and stop observed descendants of an approved host command and report unknown leftovers.
- [x] Validate Mistral keys before saving and recover from inventory failures at the terminal.
- [x] Probe the optional Bash peer once per conversation startup and omit its tool when it cannot load.
- [x] `BR1340-EX5` — Qualify the pinned Bash release in GitHub Actions with offline command and file-tool tests. Rollback: revert the release lane and its interface changes together.
- [x] `BR1340-EX4` — Reserve Cluster Mesh 0.59.0 after PRs #1457 and #1474 and align its consumer metadata. Rollback: revert the release metadata together before publication.
- [x] `BR1340-EX3` — Merge the current main release train into PR #1340. Impact: cluster-mesh 0.58.0, llm-mesh 0.38.24, current Engram pins and the existing stp candidates. Rollback: revert the integration before publication.
- [x] `BR1340-EX1` — Merge main and integrate stp with the current release train. Impact: release versions, package surface, runtime wiring, lock metadata, packaging fixtures and CI qualification for PR #1340. Rollback: revert the merge or the affected integration hunk before release.
- [x] `BR1340-EX2` — Repair the remaining CI failures from the merge. Reason: stale version assertions, the unpublished optional Bash peer and missing LLM candidates in the frozen Remote install. Impact: test expectations, optional peer wiring coverage and the candidate archives shared by Remote's packed test and image build. Rollback: revert these CI repair edits together before release.
- [x] `STPA-EX1` — `closed`: the frozen lock of the packed fixture repeats the manifest of cluster-mesh; its test asks for the new optional peer and program. Impact: test data only. Rollback: revert these lines with the manifest.
- [ ] `STPA-EX2` — `acknowledge`: `candidateClosure` no longer follows the optional peers of a package that is itself only an optional peer. Reason: chat-core and chat-ui name each other as optional peers, so no candidate could be made. Impact: chat-core joins the 12 packages, whose order is unchanged; a cycle between required packages fails with the same message. Rollback: revert the commit.
- [ ] `STPA-EX3` — `acknowledge`: chat-core 0.3.6 and cluster-mesh 0.50.0 everywhere the version is written, and the peer range starts at 0.3.4 (`STPA-FL21`). Reason: the bump check of the CI. Impact: numbers only, no publication from this branch; #1335 keeps 0.49.0. Rollback: revert the commit.
- [ ] `STPA-EX4` — `acknowledge`: three `PEERS=` lists of cluster-mesh name chat-core 0.3.6, one in `Makefile` and two in `.github/workflows/ci.yml`; the constant of `scripts/ci/publishable-ci-wiring.test.mjs` repeats the list. Reason: the qualification installs every optional peer of the manifest. Impact: these four lines, the assertion is unchanged. Rollback: revert the commit.
- [ ] `STPA-EX5` — `acknowledge`: the comments leaf accepts cluster-mesh below 0.51.0, as each release raised it before; chat-core joins the frozen fixture and the preparation of the packed consumers. Reason: 0.50.0 was refused, and chat-core is now an archive of the candidate that the frozen lock did not know. Impact: one range and the packaging test; to look at with `STPA-FL1`. Rollback: revert the commit.
- [ ] `STPA-EX6` — `acknowledge`: two steps of `validate-cluster-mesh (source)` in `.github/workflows/ci.yml` leave out `tests/workstation/agent-terminal/**`. Reason: these steps run Node 22 and Node 24.15 in a folder without the dependencies of the package, and stp needs engram-live and chat-core. Impact: stp runs in `test-cluster-mesh`, later in the same job, with the dependencies and Node 26; stp is not verified on Node 24.15 exactly. Rollback: remove the two lines and their comments.
- [x] `STPA-FL1` — Merge pins set to cluster-mesh 0.56.0, chat-core 0.3.7, llm-mesh 0.38.22 and llm-gateway 0.26.6. Packed qualification is pending CI.
- [ ] `STPA-FL2` — `attention`: Muse and Google refuse the program itself; llm-gateway records it as `reauth_required` (from `feat/stp-face`, not corrected here).
- [ ] `STPA-FL3` — `attention`: the shared gateway of h2a is used when it runs; stp does not restart it after an enrolment.
- [ ] `STPA-FL4` — `attention`: limits of the closed space told by `feat/stp-hands`: `commondir` during a granted git write, `node_modules` not searched for secrets, files such as a `Makefile` changed inside and started later outside.
- [x] `STPA-FL5` — `closed`: the new optional peer stopped the package candidates and was missing in the qualification lists. Settled by `STPA-EX2` and `STPA-EX4`.
- [x] `STPA-FL6` — The steady-state cluster-mesh publisher waits for the selected chat-core publisher before registry qualification.

- [ ] `STPA-FL7` — `attention`: h2a gives a new address to stp at each start, because it knows no provider session for this host. The seat is granted again after each start. A stable address needs about 3 lines in h2a, not written here.
- [ ] `STPA-FL9` — `attention`: a `node_modules` that a closed command creates stays on the disk. A local clone shares its git objects by hard links, and a command with the git grant can write there: not covered.
- [ ] `STPA-FL10` — `attention`: MINOR-1, a closed command has no limit of disk, memory or processes in the folder. Opinion: not for a conductor, which runs nothing; a control group before daily use of `run`.
- [ ] `STPA-FL11` — `attention`: MINOR-2, a stalled terminal can hold a question of approval and Ctrl-C. Opinion: not for a conductor, which asks nothing; to correct in the shared `consent/tty-posix.ts`.
- [ ] `STPA-FL12` — `attention`: MINOR-9, a cycle that exists only through the optional peers of an optional peer is not seen, and the `PEERS=` lists name an exact version. Opinion: accepted; look at the three lists at each chat-core release.
- [ ] `STPA-FL13` — `attention`: MINOR-10, an answer is written before it is sent, so a crash between the two loses it, and a power cut can give one answer twice. Opinion: accepted, the sender asks again.
- [ ] `STPA-FL14` — `attention`: MINOR-11, a link with a secret name inside `node_modules` is not covered. Opinion: small, to correct with `STPA-FL9`, before daily use of `run`.
- [x] `STPA-FL15` — `closed`: the test "stops within 2 seconds and leaves no process, in the closed space" failed at times under load: it looked before the kernel had ended a killed process. Corrected in the code, no longer limit; 8 runs of its file pass at load 70.
- [ ] `STPA-FL16` — `attention`: to correct before daily use. A message sent to the address of an stp that was killed is not delivered. The sender sees the refusal of h2a (`recipient_not_live`, "has no live presence"), not a silence. With `STPA-FL7`, the sender needs the new address.
- [ ] `STPA-FL17` — `attention`: MINOR-8R, `diff.external`, the filters and the drivers named by a repository still start inside the closed space. Opinion: not for a conductor; warn before daily use of `run`.
- [ ] `STPA-FL18` — `attention`: MINOR-N4, the last call can pass the budget of tokens and a failed call counts none; deleting a journal or moving the clock forward empties the hour. Opinion: accepted, the 30 turns stay a hard limit.
- [ ] `STPA-FL19` — `attention`: MINOR-N5, the private gateway stays open while another stp uses it, and outlives its keeper if that one is killed. Opinion: check at the end of the trial; compare the start time in `readRunning` before any use without a person.
- [ ] `STPA-FL21B` — `attention`: lot 1 is proved with a provider double and a bash double (219 tests). Not verified: the packed `@sentropic/bash` 0.1.0, a real Mistral call, a real pane. Three reviews: `.h2a/REVIEW-LOT1-R{1,2,3}.md`, the last one approves.
- [ ] `STPA-FL20` — `attention`: `validate-local-scheduler` failed twice here (jobs 158867107668 and 158884175655), each time with `undefined` in place of `interrupted`. The branch is not the cause: the tested archive has the same sha256 `62bc30185982b4137edfae55959c577f33eecfe1f0541ae00afb2aab330883b6` in the green run of main (job 158846987930). The runner says `running` before it listens for a stop. Corrected on `fix/local-scheduler-stop`, a separate PR; no repeated run here.
- [ ] `STPA-FL21` — `attention`: `validate-remote` (job 158884175977) ran out of memory (4 GB) while npm installed the archives. Probable cause, not proven: Remote keeps chat-core 0.3.4 and the peer asked for 0.3.6, not published. The range now starts at 0.3.4 and stp refuses to start under 0.3.6. If this job stays red, it is reproduced before any other change; no limit is raised.
- [ ] `STPA-FL22` — `attention`: `decision-metering.test.ts` failed once (job 158887830235); this branch changes neither this test nor the code of the api. Corrected with `STPA-FL20` in the separate PR; no repeated run here.
- [ ] `STPA-FL8` — `attention`: the model gateway of h2a gives a token without a credential to any program of the workstation (`POST /v1/session`, and `GET /v1/sessions` lists the open ones). To decide with h2a before a conductor keeps a gateway open for hours.
- [x] `STPA-FL23` — `closed`: a lock whose second name is renamed during the folder scan in `readPrivate` is rescanned (three scans at most, no wait); a foreign second link stays refused and more than two links are refused as before. Rollback: revert this commit.

## AI Flaky tests
- N-A: no automatic test calls a model. The proof on Mistral is done by hand and written below.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: three lanes wrote in separate folders; this branch joins them.

## UAT Management (in orchestration context)
- The owner tries the assembled tool from the private trial folder; Remote and the shared memory are joined by the owner only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Worktree `tmp/stp-cli` from `origin/main`; design, types and the three lanes read.
- [x] **Lot 1 — Join**
  - [x] Merge the three branches.
  - [x] Program `cluster-mesh-stp`: parts, stop, `/clear`, unknown effects, model change, read-only mode.
  - [x] Manifest: bin, export, optional peer, lock; chat-core built in the cold workspace.
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh lint-cluster-mesh ENV=test-stp-trial`: 0 errors.
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/agent-terminal ENV=test-stp-trial`: 176 passed.
    - [x] `make typecheck-chat-core test-pkg-chat-core SCOPE="tests --pool=threads" ENV=test-stp-trial`: 805 passed.
- [x] **Lot 2 — Trial folder**
  - [x] Archives built by make, installed apart, run by Node 24.18: build `4af3438681-105404`.
- [ ] **Mistral subscription sign-in**
  - [x] Reuse llm-mesh browser enrollment and check the key before saving it. Keep provider errors free of credentials and validate console URLs.
  - [x] Use cancellation APIs supported by the pinned TypeScript declarations.
  - [x] Wire `stp login` and `/login` with subscription-first guidance.
  - [x] Cover sign-in outcomes and credential handling with a fake server.
  - [ ] Verify cluster-mesh, llm-mesh and llm-gateway in GitHub CI.
- [ ] **Lot 3 — Proof on Mistral, on a scratch clone**
  - [x] Points 1 to 7 of section 7 of the design; point 7 from one Mistral model to another.
  - [x] Point 8, messages between two stp sessions on a private root.
  - [ ] Point 8, shared memory and a Claude session: the owner joins the memory.
  - [ ] Point 9, Remote: commands ready, not run.
- [ ] **Lot 5 — stp as a conductor through h2a, first step: read only** (criteria a, b, c, d, h of swarm)
  - [ ] Not yet re-tested: the last run of the stp tests gave 190 passed and 3 failed; the 3 tests are corrected and wait for a run (disk under its limit).
  - [x] `stp --conductor`: name in h2a, link with the pane, address and process on one line, seat shown.
  - [x] Messages: signature verified before the model reads one; answers to the sender and to the coordinator only, 12 an hour, one for each message.
  - [x] Loop of 20 minutes, stopped after three failed calls; calls and tokens in the status line.
  - [x] Resume with `--conductor -c`: conversation, handled messages and allowance from the journal.
  - [x] No hand that runs or edits, no memory, no folder of conversations, whole clone only.
  - [x] Live proof on a private h2a root, clone of agent-stats, Mistral, on the sources with their types removed (not the built archive): pane, address, signed message and answer, message without signature shown and not answered, regular look, kill then `-c`.
  - [ ] The seat held: not tried, a grant needs the CONTROL role of swarm.
  - [ ] Run on the real h2a root: started by the owner's coordinator with swarm.
- [ ] **Lot 6 — Findings of the review before any write by a conductor**
  - [ ] MAJOR-2, hard link to the git settings: written, proved on the workstation, not yet run in container.
  - [ ] MAJOR-1, only the system folders are visible: written, proved on the workstation, not yet run in container.
  - [ ] MAJOR-3, no program named by the git settings: written, proved on the workstation, not yet run in container.
  - [ ] MAJOR-4, writes in node_modules are dropped: written, proved on the workstation, not yet run in container.
  - [ ] A file with a second name (hard link) is read-only in the closed space, more than 500 of them or 500,000 files refuse the command: proved on the workstation, not yet run in container.
  - [ ] MAJOR-7, a control group holds a command outside: written, proved on the workstation, not yet run in container.
- [ ] **Lot 7 — Second review, before the trial** (each proof fails without its correction; run on the workstation, not yet in container)
  - [x] MAJOR-8: in the pane of a conductor, only /help, /exit, /loop and /seat; no question, the trust of the folder included.
  - [x] MAJOR-9: budget of one hour, 30 turns and 600,000 tokens by default, from the journals of all the conductors of the folder; typed text counts.
  - [x] MINOR-4: no answer while another session holds the seat. MINOR-5: the root of the keys comes from the rule of h2a.
  - [x] MINOR-6: header of a message on one line. MINOR-7: every settings file is checked for a second name.
  - [x] MINOR-8: editor, password, helper and signature programs forced; `diff.external` is not, git fails on an empty one.
  - [x] Less spending: a long result is sent in one turn only; a regular look calls the model after a change only; a turn ends once the senders have their answer.
  - [x] The private gateway stops after 5 minutes without a call (`gatewayIdleMinutes`).
  - [x] Live on a private h2a root, Mistral, sources with their types removed: budget kept in a new conversation, signed answer in 2 calls.
  - [x] Third review. A stop: the code and the test wait for the real death of the processes inside the same 2 seconds, and stp says how many are left. Before: still visible 36 and 23 times in 150 stops, 8 ms at most, none survived. After: 0 and 0, load 80.
  - [x] MINOR-4R: the messages wait while the seat is not known, or while h2a gives a reason instead of a holder; the seat is read before each answer.
  - [x] MINOR-N1: the start of a conductor asks nothing, a new conversation without `-c`; `/quit` is refused. MINOR-N2: a second live conductor in the same folder does not start.
  - [x] MINOR-N3: a damaged journal of the last hour stops the start of a conductor, and its name is told. MINOR-N4 and N6: texts of the trial page.
  - [x] The address, the process and the full path of the folder are shown at the start and by `/seat`.
  - [x] Fourth review. MINOR-4R2: without the seat, free or not, the messages wait and one line says for what; the seat is read again just before a message leaves, and what has no answer waits again.
  - [x] MINOR-N7: each process is counted once; a process that took the number of a dead one gets no signal.
  - [x] MINOR-12: the proof with the real bwrap, on the build of 542e453d3f installed for the trial: 16 of 16.
  - [x] On the same build: `kill -9` then `-c`, the conversation stays and a signed message still waits without the seat.
  - [ ] An answer with the seat held: not proven, to see in the trial, the seat is given by swarm only.
  - [x] First CI of the lot: a package that comes anyway is built before those that name it (`STPA-EX2`), and the test of chat-core names 0.3.6.
  - [x] Second CI of the lot: the comments leaf accepts 0.50.0, and the frozen lock knows chat-core 0.3.6 (its check fails before, passes after, on the archive with the sha256 of the CI). The rest of the lazy lane: to see in CI.
  - [x] The published chat-core 0.3.5, then 0.3.4, installed beside the program: stp refuses to start and names both versions; before, it started with 0.3.5. With 0.3.6 it loads. Run on the workstation, the packed test in CI.
  - [ ] Types, tests and lint in CI or in container on this head.
- [ ] **Lot 8 — Repeat one instruction in the pane (`/loop`)**
  - [x] `/loop <interval> <instruction>` saves one instruction per conversation (`5m` to `24h`); `/loop`, `/loop off` and `/loop on` show, remove and resume it; a reopened conversation shows it paused.
  - [x] A scheduled turn only lists, reads, searches and runs the fixed Git reads; mail is read first; three failed turns pause the loop; paid gateway calls stay paused unless `loop.allowPaid` is set.
  - [x] 257 tests passed in 18 specs, with fake clocks, models, programs and terminal streams only.
  - [ ] Limit: real accounts, models and a live pane tried with Mistral and Claude models only; Codex, Muse and Google not tried.
  - [ ] Limit: ceilings are per repository folder (by default 30 turns and 600,000 tokens an hour, ten times that a day), not per account; a usage log rewritten at equal length is not detected.
  - [ ] Limit: a program running under the same account can still type in the pane.
- [ ] **Lot 9 — One read-only stp job, started by a person (lot C)**
  - [x] `cluster-mesh-lane run --profile stp` runs one metered turn: the brief by stdin, a networkless read-only worker, an audited answer and a receipt.
  - [x] 96 tests passed in 9 specs, with fakes only.
  - [x] Mistral review: `APPROVE WITH CHANGES`; corrections done.
  - [x] First real read-only job on Linux: one turn, 15,495 tokens, 14 s, network off. A too small ceiling was refused, a duplicate name was not started again and a stop was obeyed.
  - [ ] First real launch on Linux, checking first:
    - [ ] Supported Node (24.18) and a CLI entry that matches the installed bin name.
    - [ ] Perl with the `Socket` module; the relaunched pilot accepts its private socket only, never a file or a shell pipe.
    - [x] A recent enough `bwrap`, user namespaces allowed, `git` and `flock` present.
    - [x] A working systemd user manager, the lanes slice, `XDG_RUNTIME_DIR` and readable cgroup v2.
    - [x] The built layout inside the cage (`worker.js`, `engram-live`) and a compatible chat-core 0.3.x.
    - [x] A dedicated linked worktree on a named branch, outside the main checkout, not the home folder or a temporary directory.
    - [ ] Owner settings: `loop.allowPaid` only for a gateway model, provider login ready, policy file mode 0600.
    - [ ] State and gate directories usable, disk and memory floors met, pane locale chosen, `umask 077` for the brief.
    - [ ] Fail-closed paths: no Perl, wrong stdin, a caller inside the lane slice and a wrong user each refuse without a claim.
  - [ ] CI on this head.
- [ ] **Lot 10 — Owner-listed read-only reviews**
  - [x] Changed the service-only rule here and in `.h2a/REPORT-WORKER.md` (Lot D). The pane starts the existing pilot directly because it already verifies the caller, claims the ID and enforces the read-only cage.
  - [x] Changed the separate signed grant requirement in both plans. A current seat and the owner's private list authorize these capped reviews. A key on the same account would give no independent proof of approval. A process on that account can change the list.
  - [x] The piped caller check and 19 review cases passed, including claim order, the shared ledger, receipt handling and all four stops. The peer path keeps answers quoted through compaction.
  - [x] Confirmed the two fixture corrections by the container run. The accounting case lacked paid permission and usage. A Codex authentication case timed out with the heavier discovery probe.
  - [x] Container trial: 428 tests passed and 1 skipped (no Perl in the image; the same test passed on the workstation). Lanes: 33 passed. Types and lint without error.
  - [x] Five engine switches in one real conversation (Mistral and Claude).
  - [x] Independent review: `APPROVE WITH CHANGES`.
  - [x] D1: a requested stop now has its own state, reason and exit in the receipt, the progress, lane status and the pane; the charge is kept.
  - [x] A finished job asked again shows its completion date.
  - [ ] A model that gives nothing now shows what was received; the cause for `zai-glm-5-3-flash` stays unknown until a real call.
  - [x] Container trial on this tree: agent-terminal 440 passed and 1 skipped (no Perl in the image), lane-pilot 33 passed and 1 skipped, types and lint without error.
- [ ] **Lot 4 — Final validation**
  - [x] Final head of `feat/stp-hands` merged (461d41f622).
  - [x] `make test-cluster-mesh ENV=test-stp-trial` on a159f7dc96: 4395 passed, 2 failed, 1 file stopped in its set-up; the 2 are corrected and pass (20 of 20 in their file).
  - [ ] `tests/decision-compose.spec.ts`: its set-up compiles the package and passes its 10 s limit on this loaded machine; same result on the base a93c1d4 the same hour. To see in CI.
  - [ ] `STPA-FL5` settled, then `make test-publishable-manifests ENV=test-stp-trial` again.

# Feature: Workstation conversation adapters

## Objective

- [x] Select conversation capture by the shared terminal's validated CLI host and keep the terminal available when capture cannot bind.
- [x] Preserve Claude's qualified transcript, live text, history and approval behavior through the registry.

## Scope / Guardrails

- [x] Use the existing workstation journal, wire schema, local consent and share handoff.
- [x] Work in `tmp/capture` on `feat/cluster-mesh-capture-adapters`.
- [x] Run automated checks through Make in a dedicated test environment with `ENV` passed last.
- [x] Use synthetic fixtures for capture checks.
- [x] Leave all changes uncommitted and other adapter lanes under their assigned ownership.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`, `.h2a/REPORT-CORE.md`, `.h2a/REPORT-MERGE-MAIN.md`
  - `.h2a/REPORT-CAPTURE-FIX.md`, `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/assets/remote-capture/**`, `packages/cluster-mesh/tests/workstation/remote-capture/**`
  - `packages/cluster-mesh/src/workstation/conversation/**`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/capture-*.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/launch-*.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/conversation-consent.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/resume-shares.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/service.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/share-allowlist.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/up-native-effects.ts`
  - `packages/cluster-mesh/tests/workstation/conversation/**`
  - `packages/remote/src/ui/{chat/session.ts,catalogue/index.ts,i18n/messages.ts}` for capability status text
  - `packages/remote/tests/chat-ui.test.ts`
  - `packages/cluster-mesh/tests/workstation/auto-start.spec.ts`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`, `packages/cluster-mesh/tests/workstation/subpath-imports.spec.ts`, `packages/cluster-mesh/tests/remote/mixed-capture/**`
  - `packages/cluster-mesh/tests/remote/trunk-operational-inventory.spec.ts`, `packages/cluster-mesh/tests/remote/trunk-ownership-closure.spec.ts`
  - `package-lock.json`, `api/package-lock.json`, `packages/cluster-mesh/package.json`, `packages/remote/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`, `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`, `.h2a/REPORT-CAPTURE-FIX-2.md`
  - `packages/cluster-mesh/tests/workstation/auto-move.spec.ts`, `.h2a/REPORT-CAPTURE-CI2.md`, `.h2a/REPORT-CAPTURE-APACHE.md`
  - `.h2a/REPORT-CAPTURE-BINDING.md`, `.h2a/REPORT-CAPTURE-BINDING2.md`
  - `packages/cluster-mesh/assets/claude-live-text/hooks/register.js`, `packages/cluster-mesh/tests/workstation/auto-answers.spec.ts`
  - `.h2a/REPORT-CAPTURE-QUEUE.md`, `.h2a/REPORT-CAPTURE-HOOK.md`
  - `.h2a/REPORT-CAPTURE-TERMINAL.md`
  - `.h2a/REPORT-CAPTURE-AUTOANSWER.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`, package manifests
- **Exception process**:
  - Record reason, impact and rollback in the feedback loop before expanding the scope.

## Feedback Loop
- [x] `BR1340-EX3` — Merge the current main release train into PR #1340. Impact: cluster-mesh 0.58.0, llm-mesh 0.38.24, current Engram pins and the existing stp candidates. Rollback: revert the integration before publication.

- [x] `BR1375-EX1` — Share lot: extend the listed remote-agent files and add the capture launcher and owner verifier. The local consent and native owner checks run before conversation reads or publication. Revert the Share lot together to restore the prior grant format.
- [x] `BR1375-EX2` — Integration lot: include cluster-mesh assets, package surfaces, versions, consumer fixture pins, locks and the Remote protocol text. Revert the package changes together to restore the 0.53.0 candidate.
- [x] `BR1375-EX3` — Launcher lots cover remote-agent launch modules, packaged observers, the named workstation specs and `.h2a/REPORT-LAUNCHER.md`. Revert the launcher lots together to restore the injected capture ports alone.
- [x] `BR1375-EX4` — `.github/workflows/ci.yml`: the two Node source checks stage `packages/cluster-mesh/assets`, which the launcher specs read. Impact: two copy lines. Rollback: revert them.
- [x] `BR1375-EX5` — Apply the 0.55.0 release exception to the feedbacks merge. Keep the contracts 0.3.4 requirement and admit feedbacks through the 0.55 release line. Restore main's 0.54.0 release metadata and module ranges together to roll back.
- [x] `BR1375-EX6` — Cover the capture review fixes in the launcher, consent and catalogue, with synthetic workstation specs and the public h2a handoff contract. Roll back the capture review changes together to restore the original launcher and serving behavior.
- [x] `BR1375-EX7` — Integrate the accounts release and reserve cluster-mesh 0.55.2 for capture. Align the candidate, catalog and lock metadata. Roll back the capture candidate version and its pins together.
- [x] `BR1375-EX8` — Address the four second-review blockers in the launcher and catalogue using synthetic regressions. Roll back the gate and launcher changes with their corresponding regressions.
- [x] `BR1375-EX9` — Include the automatic move fixture and CI report for the source job repair. The fixture supplies synthetic owner evidence to the conversation gate. Revert the CI fixture changes together to restore the previous tests.
- [x] `BR1375-EX10` — Merge the Apache-2.0 train, align the capture candidate pins at 0.55.2 and apply Apache-2.0 headers to new capture sources and tests. Revert the release metadata and pins together if the capture candidate is withdrawn.
- [x] `BR1375-EX11` — Bind reads and delivery to the approved source and revision across the integrated adapters. Include the third review report and synthetic races. Revert the binding changes and regressions together to roll back.
- [x] `BR1375-EX12` — Include the packaged Claude hook, automatic answer fixture and review 4 follow-up report. Bind local publications and Muse input before delivery. Revert both ends of the local protocols and their fixtures together to roll back.
- [x] `BR1375-EX13` — Include the review 5 queue report. Bind Claude preview and permission admission to the original grant. Revert the hook, its fixtures and the report together to roll back.
- [x] `BR1375-EX14` — Include the review 6 hook report. Record arrival, grant continuity, ambiguity and synthetic barrier coverage. Remove the report and this scope entry to roll back the documentation change.
- [x] `BR1375-EX15` — Include the review 7 terminal report. Record callback timing and receipt coverage. Remove the report and this scope entry to roll back the documentation change.
- [x] `BR1375-EX16` — Include the automatic-answer CI report. Record the fixture race and validation. Remove the report and this scope entry to roll back the documentation change.

- [x] Adapter folders for Codex, Gemini, Antigravity, Vibe, Muse and OpenCode belong to the parallel lanes.
- [ ] Qualify new CLI versions with installed evidence before advertising installed structured capture.

## AI Flaky tests

- [x] Synthetic fixtures only. Any failing regression stays visible in the core report.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Use one integrated worktree and one test cycle for this merge.

## UAT Management (in orchestration context)

- [ ] Perform UAT on the integrated branch at the commit under qualification.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch with the harness branch check and read the workstation contract.
- [x] **Lot 1 — Capture and projection**
  - [x] Export the contract first, register the lane entrypoints and route Claude through its adapter.
  - [x] Pass the authorised catalogue host and terminal owner to capture. Screen the summary and send an explicit capability reason when unavailable.
  - [x] Exercise registry, authority and projection in `adapters.spec.ts`, and Claude in `claude-session.spec.ts`, `stream.spec.ts`, `waiting.spec.ts`, `history.spec.ts`, `older-pages.spec.ts`, `pane-cost.spec.ts`, `credit.spec.ts` and `terminal-gate.spec.ts`.
  - [x] Exercise the unavailable message, badge and retained terminal in `packages/remote/tests/chat-ui.test.ts`.
- [ ] **Lot 2 — Final validation**
  - [x] Verify workstation link integration in `link.spec.ts`, `catalogue-recovery.spec.ts` and `withdrawal.spec.ts`.
  - [x] Integrate main's feedbacks and Remote chat-ui changes with the 0.55.0 capture adapters.
  - [x] Pass the focused cluster-mesh typecheck, `tests/modules/registry.spec.ts` and `tests/workstation/package-surface.spec.ts`.
  - [x] Pass the Remote chat-ui check and the isolated workstation conversation rerun. Record the feedbacks results in `.h2a/REPORT-MERGE-MAIN.md`.
  - [ ] Open two different CLI shares, check their badges and feeds, and verify an unbound share still reaches its own terminal.
- [ ] **Lot 3 — Capture review**
  - [x] Cover consent and catalogue serving in `remote-capture/launcher.spec.ts`.
  - [x] Cover witness lifetime, producer authorization, unrelated hooks and oversized Muse events in `remote-capture/launch-selection.spec.ts`.
  - [ ] Run cluster-mesh typecheck and the focused workstation specs in `ENV=test-capture-rework`.
  - [x] Document the h2a launcher contract and record deferred product choices in `.h2a/REPORT-CAPTURE-FIX.md`.
- [ ] **Lot 4 — Second capture review**
  - [x] Resolve the main merge and align the capture candidate at 0.55.2.
  - [x] Add regressions in `conversation/catalogue-recovery.spec.ts` for a missed Claude inventory poll and in `remote-capture/launcher.spec.ts` for grant renewal.
  - [x] Exercise the pinned finished summary in `conversation/pane.spec.ts`.
  - [x] Add regressions in `remote-capture/launch-selection.spec.ts` for in-flight renewal, witness overload and oversized unrelated Muse hooks.
  - [ ] Run cluster-mesh typecheck and focused specs in `ENV=test-capture-fix-2`.
- [x] **Lot 5 — Source and grant binding**
  - [x] Bind live, history, summary and cached content to the authorized source at read and handoff.
  - [x] Fence Muse witness admission and publication across first consent and renewal.
  - [x] Exercise synthetic source and replay races in `conversation/catalogue-recovery.spec.ts`, `conversation/pane.spec.ts`, `conversation/adapters.spec.ts`, `conversation/transcript.spec.ts` and `conversation/vibe-capture.spec.ts`.
  - [x] Exercise queued and running witnesses, leases, summaries and wire delivery in `remote-capture/launch-selection.spec.ts` and `remote-capture/launcher.spec.ts`.
  - [x] Run cluster-mesh typecheck and both workstation suites in `ENV=test-capture-binding`. Record results in `.h2a/REPORT-CAPTURE-BINDING.md`.
- [x] **Lot 6 — Observer source and grant binding**
  - [x] Preserve provisional Claude text and bind previews, permission details and replies to the producer, transcript and grant.
  - [x] Admit Muse before reading observer input and trace the remaining witness producers.
  - [x] Cover same-session copies, missing evidence, renewal and delayed stdin in the synthetic conversation and remote-capture suites.
  - [x] Check types and run both suites in `ENV=test-capture-binding2`. Record results in `.h2a/REPORT-CAPTURE-BINDING2.md`.
