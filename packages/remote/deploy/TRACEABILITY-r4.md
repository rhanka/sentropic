# Lot traceability — deploy r4 (PR 60, `feat/remote-monday-deploy`)

Governed location for the finding → commit → test mapping. The round
reports (`.h2a-report-*.md` at the repo root) are working snapshots the
conductor may land with the lot; this file is the tracked record, so a
fresh checkout keeps the mapping without the scratch trees (`.h2a/` is
ignored).

Scope: draft PR 60, branch `feat/remote-monday-deploy`, head `ce64af3`
(36 commits, 28 files, stacked on the audit-sinks lot).

## Green execution credit (first application and replay)

`Checks (remote)` — including the real-database suites — is green at
`ce64af3` in two independent runs: pull-request workflow run
47958209900 and push run 47958202056 (both `completed / success`).
`Checks (wave0)` is green in the pull-request run. CI is the judge of the
real-database suites: the script phase runs the Job's real script end to
end twice — first apply plus replay against the same script-phase
database before the drop, under the Job's `sh -ec` command — and the node
witness runs the per-role probes on real connections, with a pass-count
guard so an all-skipped run cannot read green (`apps/remote/Makefile:92`,
witness block `:84-92`). First application and replay are therefore both
proven by execution at this head, not by text pins alone. The earlier
`5bcc5a9` runs (47939294842 and 47939286636) are superseded by the two
runs above.

Deliberate grouping note: the r2 round proposed one commit per finding;
the lane landed the blocker fix as `a58e936` and the three minor fixes
bundled as `5bcc5a9`. The `a58e936` subject names a display-text
comparison the diff removes and substitutes with three identity counts —
the content (identity predicates the Job uses) is what a future bisect
should look for. The r3 round likewise landed bundled, as five commits:
`7f119fb` bundles the replay proof and the SAT-15 note correction,
`b64b988` stages the server-lot site-login and clock-bound
configuration, `db3b13e` lands this tracked record, and the two
CI-driven follow-ups `da85fb7` (accumulate secret references into a
mutable builder, then alias it to the readonly view —
`apps/remote/src/config/startup.ts:364-387`; the subject says "by copy"
but the diff copies nothing) and `ce64af3` (restore the recipe to one
shell by moving the replay comment above the target, plus the
empty-container-id guard — `apps/remote/Makefile:53-56`; the subject
names the container start position, which is unchanged) repair the
type-gate and split-recipe defects the first two exposed. The mapping
below records the landed grouping.

## Finding → commit → test (landed through `ce64af3`)

Findings of the deploy r4 review:

| Finding | Fix commit | Test |
|---|---|---|
| BLOCKER-1 final barrier check | `03bc332` (schema resolution in `cb7d4e9`) | `manifests.test.ts` barrier assertions; witness guard and before/after count (`migration-job-pg.test.ts:296-317`); real script in `make test-remote-db`, green at HEAD |
| BLOCKER-2 recovery and shell routes | `6a76e1f` (route drafts deleted; rules in the platform request) | Absence tests plus request rule-list test; both renders carry 0 route objects |
| MAJOR-1 migration credential on app pod | `a9f385d` | `overlay-contract.test.ts:100-106` ban plus negative fixture; Job retention asserted (`apps/remote/tests/overlay-contract.test.ts:220-226`) |
| MAJOR-2 single executable SQL owner | `cb7d4e9` | Generator-order and fail-closed tests (`apps/remote/tests/manifests.test.ts:401`, generator `:421-423`); real script executed in CI, green at `ce64af3` in runs 47958209900 and 47958202056 |
| MAJOR-3 harness forward order | `85955fa` | Absence-of-effect assertions (`sat-fault-harness.test.ts:94-112`) |
| MAJOR-4 real-database evidence | `3cc8648`, `d59251a`, `a58e936` | `make test-remote-db` two-layer witness; `Checks (remote)` green at `ce64af3` in runs 47958209900 and 47958202056; replay delta closed by `7f119fb` with execution credit at this head |
| MAJOR-5 rollback session mechanism | `cd6898d` | Runbook gate test (`manifests.test.ts:310-331`) |
| MAJOR-6 request inventory and TLS | `1f0521b`, `d59251a` | Projected-items vs inventory test (`manifests.test.ts:227-274`) |
| MINOR-1 presence count of two | `6b2db16`, `d59251a` | Presence pins (`apps/remote/tests/manifests.test.ts:401`, presence `:440-445`); executed in the green script phase |
| MINOR-2 guard-specific error | `342040e` (positive control in `3cc8648`) | Guard-error assertions; witness guard and positive-control tests (`migration-job-pg.test.ts:306-317`, `:389-439`) |
| MINOR-3 effective EXECUTE leak check | `aacf3a2` | Null-ACL and per-role assertions; witness leak query (`migration-job-pg.test.ts:264-277`) |
| MINOR-4 neighbor fingerprint | `61486fb`, `d59251a` | Before/after pins; exact-query seeded sensitivity test (`migration-job-pg.test.ts:181-207`, `:363-387`), green at HEAD |
| MINOR-5 perimeter assertions | `61486fb`, `d59251a`, `5bcc5a9` | `assertNetworkPolicy`, `assertJobNetworkPolicy` (`manifests.test.ts:140-190`) |
| MINOR-6 rollback capture table | `79eb277`, `d59251a`, `5bcc5a9` | Runbook capture gate test (`manifests.test.ts:321-330`) |
| MINOR-7 fault-map title and coverage | `16a081d`, `5bcc5a9` | Fault-driven 13-case map test (`sat-fault-harness.test.ts:12-43`) |
| MINOR-8 placement and admission | `1f0521b`, `d59251a` | Request text; receipt still owed |
| MINOR-9 report location | This file | This file is the governed location; round reports stay working snapshots |

Findings of the PR 60 review:

| Finding | Fix commit | Test |
|---|---|---|
| PR60-BLOCKER-1 Job catalog predicates | `d59251a` (witness identity counts in `a58e936`) | Column and `to_regprocedure` pins; real script and witness in `make test-remote-db`, green at HEAD |
| PR60-MAJOR-1 single edge-rule owner | `6a76e1f`, tests and request in `d59251a` | Absence tests; extended request rule-list test; renders verified with 0 route objects |
| PR60-MAJOR-2 witness runs the Job script, in CI | `d59251a`, `a58e936` | Wiring test (runner, recipe, CI markers, pass-count guard); green database run at `ce64af3` in runs 47958209900 and 47958202056; script-fidelity and replay closed by `7f119fb` |
| PR60-MAJOR-3 migration-role grants stated and proven | `d59251a` | Request-precondition test; non-superuser apply in both witness layers, green at HEAD |
| PR60-MAJOR-4 owner-role membership | `d59251a` | Static pins; Job effective-privilege probes; witness matrix, green at HEAD |
| PR60-MINOR-1 definition-level fingerprint | `d59251a` | Definition pins; exact-query extraction; seeded negative control, green at HEAD |
| PR60-MINOR-2 rollback capture set | `d59251a`, `5bcc5a9` | Extended runbook gate test |
| PR60-MINOR-3 fault-map entries | `5bcc5a9` | 13-case expected list; each mapped fault asserted present in the plan |
| PR60-MINOR-4 Job perimeter | `d59251a`, `5bcc5a9` | `assertJobNetworkPolicy`, policy count 2; renders verified |
| PR60-MINOR-5 lifecycle and digest | `d59251a` | Lifecycle test (deadline, connect timeout, digest equality); request pins |
| PR60-MINOR-6 report location | This file | This file is the governed location |
| CI failures 52, 53, 55 at `16a081d` | `6a76e1f`, `d59251a` | Source- and render-mode suites; wave0 and remote CI green at HEAD |

Findings of the PR 60 r2 review:

| Finding | Fix commit | Test |
|---|---|---|
| R2-BLOCKER-1 real-database suite red at HEAD | `a58e936` | `make test-remote-db` inside `Checks (remote)`: success in runs 47958209900 and 47958202056 at `ce64af3` |
| R2-MINOR-1 Job policy left ingress unrestricted | `5bcc5a9` | `networkpolicy-job.yaml:22` both policy types, no ingress rules; pin at `manifests.test.ts:179-180` |
| R2-MINOR-2 two acceptance cases unmapped | `5bcc5a9` | Map entries (`fixtures/sat/harness.ts:59`, `:66-67`); 13-case list (`sat-fault-harness.test.ts:25-28`) |
| R2-MINOR-3 script-phase fidelity and replay | `7f119fb` (recipe repair in `ce64af3`) | Recipe, runner and manifest pins listed below; proven by `make test-remote-db` in runs 47958209900 and 47958202056 at `ce64af3` |
| R2-MINOR-4 traceability in untracked reports | This file | This file is the governed location; mapping refreshed to `a58e936`/`5bcc5a9` with the landed grouping noted above |
| R2-MINOR-5 capture canonical form contradiction | `5bcc5a9` | `ROLLBACK-r4.md:45` matches the preamble at `:33-36`; capture string pins green in CI |

## Findings of the PR 60 r3 review (landed through `ce64af3`)

| Finding | Fix commit | Test |
|---|---|---|
| R3-MINOR-1 Job replay unproven; script phase differs in three ways | `7f119fb` (recipe repair in `ce64af3`) | `apps/remote/tests/manifests.test.ts` recipe pins (sh-ec command, two runs, replay-before-drop, ConfigMap-sourced `/sql`) plus runner marker pins (`migration-job-runner.ts` materializes `/sql` from the rendered generated ConfigMap; `Makefile` runs the script twice under `sh -ec` with `/sql` mounted from the run directory); proven by `make test-remote-db` inside `Checks (remote)`, green at `ce64af3` in runs 47958209900 and 47958202056 |
| R3-MINOR-2 traceability only in untracked reports | `db3b13e` | This file carries the finding → commit → test mapping with the landed grouping and the green run references |
| R3-MINOR-3 SAT exclusion reason misstates the live workstation case | `7f119fb` | `sat-fault-harness.test.ts:24` records SAT-15 as the live real-workstation case, Wave 3, with no deploy-side fault point; 13-case map test unchanged |
| Server-lot configuration (site-login wiring and verified clock bound) | `b64b988` (startup repair in `da85fb7`) | `apps/remote/tests/overlay-contract.test.ts` (overlay pins, startup field pins, request pins, three new negative fixtures in `fixtures/manifests/negative.ts`); `apps/remote/tests/activation.test.ts` (parser defaults, acceptance and rejection cases); staged values are allowlist env in both overlay `config.yaml` files plus the open bound item in the platform request |
| Follow-up: readonly accumulation type error in `b64b988` | `da85fb7` | Mutable-builder accumulation, readonly alias bound once after all writes (`apps/remote/src/config/startup.ts:364-387`); typecheck clean at HEAD; `overlay-contract.test.ts` and `activation.test.ts` green at `ce64af3` |
| Follow-up: split-recipe defect in `7f119fb` (empty container/network names in a split second shell) | `ce64af3` | One-shell recipe restore plus empty-container-id and readiness guards (`apps/remote/Makefile:53-62`); `manifests.test.ts` recipe pins; replay green at `ce64af3` in runs 47958209900 and 47958202056 |

R4-MINOR-1 (this record described the unlanded round and the previous
head) is closed by this record, which refreshes the scope, green credit,
line references and landed grouping to `ce64af3` as above.

## Open items (not scored against this lot)

- Owner: platform. `REMOTE_UTC_ERROR_BOUND_MS` has no verified value for either tier. The platform must confirm, per tier, the bound value and the synchronization source it was verified against; the receipt must confirm both. Until then the server refuses to boot and the deploy fails closed by construction.
- Owner: rotation change. No rotation is staged (`REMOTE_PREVIOUS_SESSION_KEY_REF` unset, no previous-key Secret); a rotation adds both together and the receipt names them.
- Owner: owning lane for each gate. Cross-lane gates: real two-instance database qualification and the full automated acceptance suite (second deploy sub-lot); live browser, workstation, canary-login and rollback-rehearsal evidence; the governed identity-provider neutralization mechanism; the candidate workload digest and real owner/workstation identifiers (staged placeholders fail closed); platform receipt answers — database placement, pod labels, Job admission and egress alignment, migration-role grants per the stated precondition, applied route object per tier, shell confirmation, and the rollback canary route and identity.
