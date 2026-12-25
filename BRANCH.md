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
  - `packages/cluster-mesh/tests/storage/cold-workspace.sh`
  - `package-lock.json` (through the make targets of the repository)
  - `packages/cluster-mesh/src/workstation/lane-pilot/**`, `packages/cluster-mesh/tests/workstation/lane-pilot-policy.spec.ts`, `packages/cluster-mesh/README.md` (lot C)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (`STPA-EX1`)
  - `scripts/ci/package-candidate.mjs` and its test (`STPA-EX2`)
  - `api/package-lock.json`, `ui/package-lock.json`, `packages/{chat-core,remote}/package.json`, `packages/{chat-core,cluster-mesh}/CHANGELOG.md`, `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`, fixture `selected/package.json`: version references only (`STPA-EX3`)
  - `packages/cluster-mesh/src/modules/catalog.ts` (range of the comments leaf), `packages/cluster-mesh/tests/modules/registry.spec.ts`, `packages/cluster-mesh/packaging.mk`, `packages/cluster-mesh/tests/packaging/{prepare.sh,stp-chat-core.spec.ts}` (`STPA-EX5`)
- **Exception process**: `STPA-EXn`, declared in `## Feedback Loop` with reason, impact and rollback before use.

## Feedback Loop
- [x] `STPA-EX1` — `closed`: the frozen lock of the packed fixture repeats the manifest of cluster-mesh; its test asks for the new optional peer and program. Impact: test data only. Rollback: revert these lines with the manifest.
- [ ] `STPA-EX2` — `acknowledge`: `candidateClosure` no longer follows the optional peers of a package that is itself only an optional peer. Reason: chat-core and chat-ui name each other as optional peers, so no candidate could be made. Impact: chat-core joins the 12 packages, whose order is unchanged; a cycle between required packages fails with the same message. Rollback: revert the commit.
- [ ] `STPA-EX3` — `acknowledge`: chat-core 0.3.6 and cluster-mesh 0.50.0 everywhere the version is written, and the peer range starts at 0.3.4 (`STPA-FL21`). Reason: the bump check of the CI. Impact: numbers only, no publication from this branch; #1335 keeps 0.49.0. Rollback: revert the commit.
- [ ] `STPA-EX4` — `acknowledge`: three `PEERS=` lists of cluster-mesh name chat-core 0.3.6, one in `Makefile` and two in `.github/workflows/ci.yml`; the constant of `scripts/ci/publishable-ci-wiring.test.mjs` repeats the list. Reason: the qualification installs every optional peer of the manifest. Impact: these four lines, the assertion is unchanged. Rollback: revert the commit.
- [ ] `STPA-EX5` — `acknowledge`: the comments leaf accepts cluster-mesh below 0.51.0, as each release raised it before; chat-core joins the frozen fixture and the preparation of the packed consumers. Reason: 0.50.0 was refused, and chat-core is now an archive of the candidate that the frozen lock did not know. Impact: one range and the packaging test; to look at with `STPA-FL1`. Rollback: revert the commit.
- [ ] `STPA-EX6` — `acknowledge`: two steps of `validate-cluster-mesh (source)` in `.github/workflows/ci.yml` leave out `tests/workstation/agent-terminal/**`. Reason: these steps run Node 22 and Node 24.15 in a folder without the dependencies of the package, and stp needs engram-live and chat-core. Impact: stp runs in `test-cluster-mesh`, later in the same job, with the dependencies and Node 26; stp is not verified on Node 24.15 exactly. Rollback: remove the two lines and their comments.
- [ ] `STPA-FL1` — `attention`: the two version numbers are looked at again at the merge, after the cutover.
- [ ] `STPA-FL2` — `attention`: Muse and Google refuse the program itself; llm-gateway records it as `reauth_required` (from `feat/stp-face`, not corrected here).
- [ ] `STPA-FL3` — `attention`: the shared gateway of h2a is used when it runs; stp does not restart it after an enrolment.
- [ ] `STPA-FL4` — `attention`: limits of the closed space told by `feat/stp-hands`: `commondir` during a granted git write, `node_modules` not searched for secrets, files such as a `Makefile` changed inside and started later outside.
- [x] `STPA-FL5` — `closed`: the new optional peer stopped the package candidates and was missing in the qualification lists. Settled by `STPA-EX2` and `STPA-EX4`.
- [ ] `STPA-FL6` — `attention`: `publish-cluster-mesh` does not wait for `publish-chat-core`, and cluster-mesh 0.50.0 asks for chat-core 0.3.6. The qualification after publication tries again while chat-core is not visible. To look at before the merge.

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
- [ ] `STPA-FL20` — `attention`: `validate-local-scheduler` failed twice here (jobs 158867107668 and 158884175655), each time with `undefined` in place of `interrupted`. The branch is not the cause: the tested archive has the same sha256 `62bc30185982b4137edfae55959c577f33eecfe1f0541ae00afb2aab330883b6` in the green run of main (job 158846987930). The runner says `running` before it listens for a stop. Corrected on `fix/local-scheduler-stop`, a separate PR; no repeated run here.
- [ ] `STPA-FL21` — `attention`: `validate-remote` (job 158884175977) ran out of memory (4 GB) while npm installed the archives. Probable cause, not proven: Remote keeps chat-core 0.3.4 and the peer asked for 0.3.6, not published. The range now starts at 0.3.4 and stp refuses to start under 0.3.6. If this job stays red, it is reproduced before any other change; no limit is raised.
- [ ] `STPA-FL22` — `attention`: `decision-metering.test.ts` failed once (job 158887830235); this branch changes neither this test nor the code of the api. Corrected with `STPA-FL20` in the separate PR; no repeated run here.
- [ ] `STPA-FL8` — `attention`: the model gateway of h2a gives a token without a credential to any program of the workstation (`POST /v1/session`, and `GET /v1/sessions` lists the open ones). To decide with h2a before a conductor keeps a gateway open for hours.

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
