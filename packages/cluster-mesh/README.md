# @sentropic/cluster-mesh

Injectable Cluster Mesh control-plane contracts and a functional single-instance
runtime.

## Following a page's comments

`cluster-mesh pages follow --site <origin> --page <artifactId> --as <instance> [--once] [--root <folder>]`
asks Pages every 15 seconds whether a comment of the page owner waits on the
page. Questions are signed with the session's h2a key; no new secret is
created. When a comment waits, the command stores one fixed notice in the
session's h2a inbox; with `--once` it also prints the notice and ends after
the receipt. Before the first question it checks the store, the instance,
its key and a dry-run send, and refuses to start when delivery could not
work. If the key is not accepted yet it prints the public key and the
`artifacts_comments_follow` call to make. The command always ends by
itself: after `--once` and its receipt, after 110 minutes at most, or at
once on SIGTERM, SIGINT or SIGHUP.

## Sharing a Claude conversation with Remote

The workstation asks for consent before sharing existing and future exchanges
with the site. This includes prompts, replies, tool calls and results, permission
requests and the session title. The current agreement is `masked-history-v3`.
An older grant still allows the terminal but requires fresh consent for history.

The workstation replaces recognized passwords, keys and tokens with `[masked]`
before sending conversation text. For example, `curl --password=violet url`
becomes `curl --password=[masked] url`. A quoted Authorization header can span
lines without hiding the next argument. Ambiguous assignments can hide a
whole line. Live text can pause while the next word resolves a possible
line break in a URL password or GitHub token.

**Unrecognized secrets can reach the site unchanged.** Check free sentences,
unfamiliar formats, encoded values and values continued on the next line or
in another message. The site can also receive the raw text of the session, including secrets.

The short status line includes the reason for an unexpected stop. For example,
`link=stopped:enrolment-hard-expired` indicates that the agreement expired. An ordinary
`down` leaves the line at `link=stopped`.

### Answering from a phone

With a compatible Remote site, workstation host and Claude live-text plugin,
the phone in control can answer a pending request on its conversation card.
The session must share the conversation under `masked-history-v3`. Sharing
only the terminal gives no answer cards. The site must bind the grant to
this phone and session, and the host must confirm the current control lease.

Check the full request, including any flags. For Bash, Edit, Write and
WebFetch, choose **Yes, this time** or **No**. When Claude asks one to four
questions, answer each of them with one option, with several where Claude
allows it, or with your own words, and send them together. Or choose
**Do not answer**. An answer applies to that request only. It sends no
keystrokes and saves no permission. Use the terminal for plans, other tools,
masked or incomplete requests and any card without choices. A decision
already made in the terminal stands.

A question can be asked before anyone opens the conversation. It can be
answered for as long as it is open in the terminal. Every other request
needs the conversation open on the phone when it is made.

A question stays at the workstation when an option has a preview, when an
option of a multiple choice contains a comma, when two questions have the same
text or when another request waits beside it. The phone then shows the
questions and their options, and says to answer on the workstation.

**Sent…** means the phone is waiting. **Answer handed to Claude** means
the plugin took the answer. Check the terminal for the tool result. If
delivery is unknown, check there before doing anything else. The phone
does not resend the answer automatically.

The workstation converts the remaining control authority to a deadline on
its own wall clock. The plugin checks that deadline and the answer file's
two-second age limit before and after claiming it. A backward wall-clock
step during that window can extend eligibility by up to the two seconds
of file age measured on that clock.

To pause phone answers for all sessions using this workstation configuration,
run these commands as the workstation user in the same environment as Remote.

```sh
dir="${XDG_CONFIG_HOME:-$HOME/.config}/sentropic/live-text"
mkdir -p -m 700 "$dir"
touch "$dir/answers.off"
```

Remote, the terminal and conversation notices stay available. The marker
blocks new answers and prompts withdrawal of pending files. It cannot undo
an answer already taken. To resume, run `unlink "$dir/answers.off"` in
the same shell, reopen the conversation and use a fresh request.

After an automatic start, the phone can read a shared conversation that came
back, but its cards have no choices. To answer again, share the session once
more in a local terminal, agree to share its conversation, then take control
on the phone. A short link loss does not require this.

## Sharing a CLI conversation

In a paired workstation's local terminal, run `h2a remote on <session> --confirm on --live-chat`.
The local prompt names the tool. Confirm again after the selected conversation changes. A refused
conversation keeps the existing grant. When capture is unavailable, the session can be shared as a terminal.

| CLI | Required native session |
| --- | --- |
| Claude Code | Already running in the native terminal with a verified Claude session. |
| Codex | Already running on Linux, in a tested version: one foreground Codex process that holds one rollout open for append. |
| Vibe | Already running on Linux, in a tested version, with its private app-server lease and unified store. |
| Gemini | Start with the packaged extension through a trusted launcher, or use a launcher that already witnesses the same running selection. |
| Antigravity | Start with the packaged hooks and an attested TUI selection. A shared-server hook alone cannot prove ownership. |
| Muse | Start with the packaged observers and a launcher-owned hook spool. Capture covers the spool's lifetime. |
| OpenCode | Start with the packaged TUI plugin and a paired, authenticated read-only server transport. The current TUI route must agree with the server session. |

For Claude previews and permission details, update the packaged `claude-live-text`
hook and workstation reader together. The hook uses the classic event's session
and transcript path plus the Claude PID. Its sandboxed metadata probe needs
Linux procfs and Node on the system path (`/usr/local/bin:/usr/bin:/bin`).
If the process, file or share cannot be verified, the reader waits for the
verified transcript and leaves approvals in the terminal.

Questions need no new reader: the module of 0.56.1 also works with a reader of
0.55.12 or 0.56.0. A plugin that carries it, such as h2a, copies `hooks/register.js`
unchanged and names it under `modules` in a hooks file that only Claude loads
(`hooks/claude.json` in h2a). A session that is already open takes the module after
`/reload-plugins`. A question that is open at that moment is answered in the terminal.

Gemini, Antigravity, Muse and OpenCode depend on h2a's trusted capture handoff.
Use the [launcher contract](assets/remote-capture/README.md) to wire launch, consent and serving.
The packaged observers require installed evidence for structured chat, and fixture evidence
stays contract-only. 0.55.2 writes version 5 of the share list when a non-Claude conversation
is approved. Update the service and its readers together.

Codex and Vibe need no installed evidence: the live process proves the conversation, and the
digest in the agreement is checked again for each page. A version that was not tested stays closed.
The page sends Codex, Vibe and Muse one plain line at a time, once their turn is over. Several
lines, commands, questions and permissions stay at the workstation.
Vibe pages can exceed the wire limit when a single tool result is large.

## Sharing every session at once

With Remote running, use a local terminal on the workstation:

```sh
h2a remote on --all                              # preview, changes nothing
h2a remote on --all --confirm on --live-chat
h2a remote off --all
```

Without `--confirm on`, the command only prints a preview, under any agent or none.
For each tool it gives the number of conversations that are readable and not
readable, the reason for each one that is not, then the sessions left out.

With it, the command lists every running session of every folder and asks for one
code. Nothing is shared without that code. A session marked `conversation` also
shares its messages, under the same terms as a single `on`. The proof is searched
for every tool in its live process, and checked again after the code. When the tool
of a session is unknown, exactly one search must succeed. A session marked
`no conversation` is shared without its messages, with the reason beside its name.
Without `--live-chat`, this is the case for all of them.

For tools other than Claude, permission requests are handled at the workstation.

* Excluded sessions, and sessions stopped one by one with `off <session>`, are
  left out and named. Run `h2a remote on <session> --confirm on` to bring a
  stopped session back.
* A session that closes or changes while you read the list is skipped and named.
  If the share list changes, or Remote stops, nothing is shared.
* To keep the sessions of some folders on the workstation, write the full path of
  each folder, one per line, in `remote-control/kept-folders`, beside
  `share-allowlist.json`. The file must be yours alone (mode 0600). Folders below
  count too, links are followed, and every process of the session is looked at.
  These sessions are left out and named. If the file cannot be read, or a line is not
  an existing folder, `on --all` shares nothing and says why. `on <session>` can still
  share one of them. The file does not end a share that already exists.
* Sessions opened later are not shared. Run the command again to list only those.
* When a busy workstation cannot give its whole list of sessions, the command
  reads it again for a few seconds, then stops without sharing anything.

`off --all` asks nothing. It ends every share and keeps the sessions stopped one
by one as they are. If the running agent does not confirm within 10 seconds,
Remote is blocked until `h2a remote down`, then `h2a remote up --confirm up`.
Under an agent too old to read the current share list, both forms of `off` stop
every share.

After an automatic start, shares return as described below. The phone can read
them but cannot answer until `on --all` is run again. Starting Remote by hand
always begins with no share.

Hosts call `runRemoteControlVerbAsync("on" | "off", { ...options, all: true })`
without `session`, then print `message` as it is. Without `confirm: "on"`, `on` answers
the preview with `ok: true`. It refuses only when the list cannot be read. The MCP tools have no `all`.

## Arranging sessions by portfolio

```sh
cluster-mesh portfolio list [--json]
cluster-mesh portfolio import --list <file> --layout <file> [--write]
cluster-mesh portfolio names on|off
```

A private file, `remote-control/portfolios.json` beside `share-allowlist.json`, holds your
portfolios, their repositories and the roles. Only this command writes it. `cluster-mesh
portfolio` alone prints every word: create, rename, order, move, role and the others.

* `import` fills the record from a list of portfolios and the output of `h2a layout ls --json`.
  Without `--write` it only shows the result. `--write` fills an empty record: it is refused
  on a record that holds something else than the list, so your later changes are never lost.
  `import` is also refused while names are shown. `export <file>` writes the changes of the
  record back to the list.
* `check --layout <file>` ends with code 1 when h2a shows other names, folders or another order.
* `names on` shows what will leave the workstation and asks for a typed code at a terminal.
  From then on, shared sessions carry their portfolio, repository and role, later changes
  included. `names off` needs no code and applies at the next reading of the list.
* Folders, conversation identifiers and commands are never sent. A session that is not
  shared sends nothing. The names arrange your pages and give no right.
* Above 200 shared sessions, the list has no room for these fields and leaves without them.

Hosts can call `runPortfolioCommand(argv, { env, out, err })` from
`@sentropic/cluster-mesh/workstation/portfolio`. It resolves to the exit code: 0 done,
1 refused or different, 2 not understood.

## Starting Remote at login

Remote runs as a user service of its own, `sentropic-remote`. It shares no
folder, socket or setting with `sentropic-mesh`, which no longer lists it. It
is off by default. It needs the host commands below, a paired workstation, and
the same user and XDG paths for the service and the terminal.

Update h2a first, to a version that knows `h2a remote service run`. Then
install the unit, once: with an earlier h2a it ends at once and systemd does not
try again. Restart it after each update of h2a:

```sh
unit=assets/local/sentropic-remote.service   # in the installed cluster-mesh package
install -D -m 644 "$unit" ~/.config/systemd/user/sentropic-remote.service
systemctl --user daemon-reload
systemctl --user enable --now sentropic-remote
loginctl enable-linger   # start at boot, before any login
```

Without `loginctl enable-linger`, the service starts at the first login and
ends with the last session. `autostart` says so when it applies. It never
changes this setting.

* Enable once in a local terminal with `h2a remote autostart --confirm autostart`.
  An offline service picks up the choice on its next start. The command accepts
  the Remote sites of Sentropic only.
* A workstation whose agent runs without a saved pairing needs no new one: the
  command saves it from the running agent and its last renewal, and shows the
  name it gave. With no running agent, it answers `remote-agent-required`: start
  one or pair again.
* An agent started by hand is replaced by the service and its shares stay. If
  the service does not answer, that agent keeps running.
* After `h2a remote down`, the same command opens Remote again with no share,
  even if `down` was interrupted. If a step fails, for example on a full disk,
  nothing is opened and the former state stays.
  After `kill`, or a stop that was not confirmed, only `up` does.
* The command shows a permission code: ten characters, one use, 14 days. A new
  code replaces the former one. Entered on the Remote page, it authorizes one
  phone: the key that phone creates replaces the former one, and
  `h2a remote status` shows its fingerprint.
* `cluster-mesh status remote` shows the process. `h2a remote status` shows the
  link, the clock, the version, start time and site of the agent, and how many
  shares came back. A running worker may be waiting for the network, a qualified
  clock or the owner to reopen the site.
* `h2a remote service stop` stops the service and keeps the shares.
  `h2a remote service uninstall` ends every share, then removes the unit.
* Use `cluster-mesh disable remote` to stop Remote and cancel automatic
  starts. `h2a remote down` and a local kill also withdraw consent.
  Disable stops whichever worker is at the saved address, including one
  starting by hand. If you see `remote-stop-unconfirmed`, retry the command.
  Without a saved address, use `h2a remote down` for a manual worker.

A returned share keeps every right it had, answers to question cards included.
A share ends with `off`, `down`, `kill`, `disable remote`, an exclusion, the
end of the pairing, or a gap longer than the renewal window (14 days at most).
The end date of a site only pauses an automatic agent: it connects again when
the site does. An agent started by hand still ends there.

Each `remote on` can record a private fingerprint of the Claude session,
working directory and transcript file, even before activation. After a
restart, the same conversation can return under a different native terminal
name. It must have exactly one verified running owner. A terminal share
still grants terminal access only. Without this evidence, access stays tied
to the original terminal and its original incarnation. Missing or ambiguous
sessions stay private and are checked again. A session resumed outside the
native host, including under tmux alone, needs a native terminal to return.

A temporary site stop, replacement link or `H2A_REMOTE_OFF` leaves the
automatic choice in place. A fresh interactive `up` clears prior grants.
If the site then closes that link normally, automatic start can bring back
an empty link. Stopping the interactive worker yourself withdraws its grants
and stops automatic return.

When upgrading from 0.48.5, 0.51.0 or 0.52.0, enable while the original detached
worker is connected and the shared terminals are still running. With a
single pairing and a verifiable Linux worker, the same command can bind the
existing grants to that site. The service waits for the worker slot.
Update the service and every reader together because older readers can
report `shares=0` when they cannot read a version 4 share list.
`remote-share-scope-unknown` means the site cannot be verified. In that
case, use a fresh interactive `up` on the intended site, share the desired
sessions again, then enable automatic start.

### Going back to 0.52.0 or older

Sharing a Claude session or stopping a share writes a version 4 share list,
even when automatic start is off. Versions up to 0.52.0 cannot read it, and
0.52.0 refuses to start Remote until the file is removed.

1. With 0.53.0 still installed, run `h2a remote down`. It stops Remote and
   cancels automatic start.
2. Remove the share list as the workstation user, in the same environment as
   Remote. This ends every share. Exclusions stay in force.

   ```sh
   unlink "${XDG_CONFIG_HOME:-$HOME/.config}/sentropic/h2a/remote-control/share-allowlist.json"
   ```

3. Install the older version for the service and every reader.
4. Run a fresh interactive `up`, then share the desired sessions again.

## Renewing a Remote pairing

**Before upgrading h2a to 1.0, let each workstation complete one renewal
with cluster-mesh 0.52.0 or later while still running h2a 0.x.** The site must accept
the renewal. Older pairing records lack a client version, so this first
renewal saves the accepted version family. Skipping it can trigger a new
two-factor check on the current site.

For renewals, `0.98.12` and `h2a/0.98.12` identify the same program. The
workstation keeps the prefix style and major version used at pairing.
A different program name still triggers verification.

After a power cut, this release cannot automatically reclaim a renewal lock
left on ZFS, NFS or overlay filesystems. The workstation retries, but the
link can lapse if the lock still blocks renewal when the lease expires.
Within the same boot, it can reclaim a lock once it proves the owner died.

## Compatibility and releases

Sentropic owns this package and its releases in `rhanka/sentropic`. Starting with
0.11.0, releases follow SemVer: patches fix defects without changing contracts,
minor releases add backward-compatible functionality, and incompatible changes
require a major release. This compatibility commitment also applies during 0.x;
the historical breaking 0.9/0.10 changes predate this policy.

The supported compatibility window is N and N-1: the current and immediately
preceding minor release lines within the current major (initially 0.11.x and
0.10.x). Existing N-1 consumer inputs, ports and signed references remain valid
on N; new optional features require capability detection. This is an API and
contract compatibility promise, not an automatic upgrade or indefinite security
maintenance promise. Consumers should pin exact versions and lock integrity;
an older peer need not understand new optional features.

Before any major bump or field removal, Sentropic and h2a must pass cross-consumer
conformance CI against both supported lines, document migration and deprecation,
and coordinate the release. The CI gate is a release requirement; this additive
release does not claim to install that cross-repository CI. Deprecated fields
remain throughout the supported window and cannot be removed in a minor release.

Reusable public-contract fixtures live in `tests/conformance/h2a-contract.json`,
with the executable runner `tests/conformance/h2a-contract.spec.ts`. They cover
the h2a-facing boundaries, capabilities, projections, devices, NHI mapping and
federal gates through public exports. For h2a EX-12, copy both files, redirect the
runner's package import to the pinned release, and run the `N/N-1 baseline` suite
on both supported lines; run `since 0.11` only on 0.11+. JSON fixtures have an
explicit format version and contain no private keys. This supplies Sentropic's
fixtures; cross-repository CI wiring remains a separate release gate.

## Upstream bindings in 0.11

`LocalDeviceAttachmentPort` and `LocalProjectionPort` accept optional readonly
`availability: 'available' | 'gated'`, including a getter for live binding state.
Omission retains the existing available behavior. `mesh.capabilities` reads the
current values; local operations reject gated bindings with `CapabilityGatedError`
before delegation. Federal capabilities remain gated. Hosts must report whether
their concrete bindings are usable; the mesh cannot probe opaque port internals.

Projection ports may provide `supportedKinds?: readonly ProjectionKind[]`; omission
supports all three kinds and an empty list supports none. Unsupported kinds fail
with `CapabilityGatedError('local_projection')` before creation or resolution.
`mesh.capabilities.localProjectionKinds` exposes the current effective kinds
(empty when the whole binding is gated). The field is optional in the public
capability type for older providers; this adapter always supplies it.

`createDegenerateClusterMesh` accepts `nhi?: NhiLifecyclePort`. It takes precedence
over `nhiRunner`; without injection, the runner retains its existing mapping.
At least one is required. Construction checks that an injected port's `attest`,
`offboard` and `exportBundle` methods are functions; malformed ports throw
`TypeError`, even when a runner is also supplied. An injected port is trusted by
design: the host owns its authorization, input validation and effects. Shape
validation does not establish behavioral equivalence to the command adapter.
`attest` accepts optional string `role` and `scope`,
forwarded as separate `--role` and `--scope` arguments before `--root`; h2a remains
the validation authority and its errors/results pass through unchanged.
The runner adapter rejects empty/whitespace-only or leading-hyphen `instance`,
`role` and `scope` values before building a command, with `InvalidNhiArgumentError`
(`code: 'invalid_nhi_argument'`, `argument` identifies the field).

Devices may implement `denyDeviceCode(userCode)`, returning `DeviceApprovalResult`.
The adapter delegates denial with the port as receiver. Hosts own the state
transition to `denied` and subsequent poll outcomes. Legacy ports remain valid;
calling denial without a binding throws `CapabilityGatedError('device_denial')`.
The method stays optional on the public domain interface for compatibility.

`SignedProjectionReference` accepts optional Unix-millisecond `expiresAt` and
`issuedAt`. Hosts must sign and verify `canonicalProjectionReferenceBytes(ref)`:
UTF-8 JSON in the fixed order `kind`, `reference`, `homeNodeId`, `issuer`, `keyId`,
`expiresAt`, `issuedAt`, omitting undefined timestamps and excluding `signature`.
Both project and resolve validate timestamps after verification and before delegation.
Legacy mode still accepts references without timestamps. `createLocalProjectionDomain`
accepts `requireExpiry: true` for strict mode, `maxTtlMs` to bound expiry minus
issued time (or current time when issued time is absent), and `clockSkewMs`
(default zero) to tolerate clock differences at expiry and issuance boundaries.
TTL must be positive; skew must be nonnegative; both are safe integer milliseconds.
`now?: () => number` defaults to `Date.now`; strict mode rejects non-finite clocks.
With zero skew, expiry equal to now is rejected; issuance after now is rejected.

Expiry is advisory unless strict mode AND an authenticating verifier are used.
It bounds the replay window (plus allowed clock skew), but does not prevent replay
inside it. Full G3 closure per D13 also requires a server challenge on the h2a side,
outside this package. Signing ownership (F5) remains unchanged.

`verifyCustodySignature` is exported from the package root for standalone Ed25519
verification; it returns false for malformed keys, signatures, or verification
failure. It does not enforce custody authorization, lifetime, or replay policy.

Package checks from the repository root:
`make typecheck-cluster-mesh ENV=<slug>` and
`make test-cluster-mesh ENV=<slug>` (use an isolated test environment).

Version 0.9 makes verified custody mandatory and adds action-aware authorization,
required instruction-resolution and target-liveness ports, and explicit actuation
outcomes to the existing central control-plane contracts. It retains the degenerate
topology introduced in 0.1: one Sentropic server, its attached local workstations,
local signed projections, and the existing device-code lifecycle. It does not
implement server-to-server federation.

## Lazy integration surface (0.12+, tuple of 0.14)

### Comments and generic storage candidate (0.19)

The `0.19.0` candidate adds `/storage` (neutral shared kernel),
`/storage/postgres` (host-injected SQL driver and migration assets), `/comments`,
`/comments/hono`, `/loaders/comments` and `/compose/comments`. Selecting comments
requires optional peer `@sentropic/comments ^0.3.0`; the qualified exact peer is
`0.3.0`. Root/generic storage and disabled comments composition do not evaluate it.
The host owns database connections, migration history, issued scope grants and
domain capability/resolution/decision ports. Startup verifies installed assets;
it never schedules migrations or opens its own connection.

`createCommentsPostgresStorage` and `createCommentsModule` expose the unchanged
24-method M1 persistence store, operational content/lifecycle services, and seven
bounded import/export/receipt methods. Transactions use `store.transaction().run`.
Use issued `module.withContext(grant, callback)` contexts. Full-runtime Hono
composition uses `createCanonicalCommentsNamespaceModule` and a host grant resolver;
raw lifecycle append and physical-completion routes are unavailable. Dedicated
review/submission/assignment operational APIs and SQLite parity remain separate.

The archive includes checksum-ordered PostgreSQL SQL assets and the digest-pinned
unchanged M1 conformance oracle under `assets/storage/`. The repository
[host guide](https://github.com/rhanka/sentropic/blob/feat/cluster-mesh-comments-m2/docs/comments-annotations/immo-host-guide.md)
and [installed evidence](https://github.com/rhanka/sentropic/blob/feat/cluster-mesh-comments-m2/docs/comments-annotations/evidence/installed-module.md)
describe exact calls, fragment/terminal receipt rules and tested bounds. Import
preparation stays private until one canonical root publication; acknowledgements
are progress rather than complete receipts. The host retains exact qualified
archive/lock bytes before any separately approved delivery.

### Optional provider leaves

Cluster Mesh is the single integration surface for llm-mesh and llm-gateway. Those
providers stay independent packages and never depend on cluster-mesh. They are
**optional peers**: a bare install pulls none of them, and the root entry
(`@sentropic/cluster-mesh`) has no static JS or declaration edge to any of them.

| Entry | Provider | Selected optional peers |
|---|---|---|
| `/llm-mesh`, `/llm-mesh/facade`, `/llm-mesh/enrollment`, `/llm-mesh/node`, `/llm-mesh/transport/cloud-code` | matching `@sentropic/llm-mesh` entry | `@sentropic/llm-mesh >=0.22.0 <0.27.0` |
| `/gateway` | `@sentropic/llm-gateway` root (neither auth mode) | llm-mesh + `@sentropic/llm-gateway >=0.19.0 <0.21.0` |
| `/gateway/auth` (service mode) | `@sentropic/llm-gateway/auth` | gateway + `@sentropic/mcp-auth >=0.2.1 <0.3.0`, `jose ^5.10.0` |
| `/gateway/auth-hono` (session mode) | `@sentropic/llm-gateway/auth-hono` | gateway + `@sentropic/auth-hono ^0.15.0 \|\| ^0.16.0` |
| `/loaders/<leaf>` | async typed loader (`loadLlmMesh`, `loadGateway`, `loadGatewayAuth`, ...) | as its leaf, resolved on call |
| `/compose/llm-mesh`, `/compose/gateway` | `createLlmMeshNamespaceModule`, `createGatewayNamespaceModule` | as the loaders they call |
| `/mcp/registry`, `/mcp/stdio` | Embedded `@sentropic/mcp-platform` MCP kernel entries | Platform and SDK installed transitively by mesh |
| `/compose/mcp`, `/loaders/mcp` | `createMcpNamespaceModule`, `loadMcpPlatform{Registry,Stdio,Bridge,Entry,Hono}` | as its leaf, resolved on call |
| `/mcp/artifacts` | `createArtifactsBuiltin`, `createArtifactsToolExecutor` | `@sentropic/artifacts >=0.1.3 <0.2.0`; platform embedded in mesh |
| `/mcp/memory` | `createEngramMemoryBuiltin`, `registerEngramMemoryTools` | Qualified optional engram 0.38 peer (`>=0.38.0 <0.39.0`); explicit PostgreSQL host definition |

The `./mcp/artifacts` export provides the `sentropic.artifacts` builtin factory;
its optional `@sentropic/artifacts >=0.1.3 <0.2.0` peer must be installed when
that leaf is imported. `loadArtifactsMcp` from `./loaders/mcp` acquires the same
provider through the module registry. The root entry remains usable without it.

The memory builtin and explicit-host stdio command are described in
[Memory MCP](docs/memory-mcp.md). The table above gives the
supported `@sentropic/engram` range; the record of the 0.28.0 qualification is in
[published peer qualification](docs/memory-mcp-candidate.md).
The memory of a workstation, shared by its CLIs, is described in
[Workstation memory](docs/memory-workstation.md).

Local users who can inspect the stp worker's command line can see masked path names such as `.env`, but the arguments contain neither file contents nor the brief.

Static provider re-export leaves use `export *`: same values,
types, overloads and class identity. Importing a leaf selects that provider; a
missing provider fails native ESM linking of the importing module. Loaders take a
registry from `createClusterMeshModules({ disabled? })` (one per composition root) and
reject with `ClusterMeshModuleUnavailableError` (`code: 'cluster_mesh_module_unavailable'`,
reasons `disabled | not_installed | incompatible_version | export_unavailable |
load_failed | source_unavailable`). Recognize it with `isClusterMeshModuleUnavailableError`
or by `code`, never by `instanceof` (duplicate copies have distinct constructors).
`modules.probe()` reports metadata-only availability without evaluating providers;
pass `modules` to `createDegenerateClusterMesh` to expose `capabilities.modules`.
Other catalogued capabilities are listed as `source_unavailable` until a
later minor delivers them.

### Workspace store

`@sentropic/cluster-mesh/workspace-store` exposes the V1 key, receipt and broker
ports for h2a. Probe `workspace-store` through `modules.probe()` before selecting
a backend, then call `loadWorkspaceStore(modules)` from
`@sentropic/cluster-mesh/loaders/workspace-store`. The normal typed module
refusal applies. The host supplies the `WorkspaceStorePortsV1` implementation.

`ensure` returns a scoped reservation for an immutable tree. `lease` binds it
to a lane generation and returns a read-only mount. Release follows confirmed
detach. GC can collect after the last lane's PR merges once no pin, lease or
resumable lane protects the generation.

Pass the npm lockfile's package map to `planWorkspaceStoreViewV1`. The trusted
builder records the plan and exports root dependencies without lane workspace
links or their bin links. The local broker's `attachView` verifies the lease's
local generation and required rebuilds, recreates workspace links and bins, and
copies workspace-dependent and local tarball packages. The lane owner may supply
the paths of verified lane-local installs. Fall back to private npm for any
required path the lane cannot supply or for links nested under root dependencies.

Both local view methods take the lease ID and lane generation. Supply
`LocalWorkspaceStoreHostV1.laneDirectory` to resolve the recorded owner and
generation to a directory. Under its exclusive lock, the broker checks the lease
and verifies that the requested directory resolves to the authorized one. Call
`materializeView` with readers quiesced, then confirm detach and release the lease.

**Startup preflight (fail closed before bind).** llm-gateway imports its auth peers
only at verification time, so importing an auth leaf proves nothing. Await
`loadGatewayAuth(modules)` (service) or `loadGatewayAuthHono(modules)` (session)
before binding any listener; they resolve and evaluate the selected peer graph
**from the installed gateway's location**. `createGatewayNamespaceModule(modules,
{ enabled, authMode: 'service' | 'session' | 'host', createRouter })` does this for
you; `host` selects no gateway auth peer (host-injected `CallerAuthPort`).

**Topology guard.** Every leaf, loader and compose entry first runs the guard, once
per set of evaluated copies: more than one evaluated cluster-mesh copy, an llm-mesh
resolved from cluster-mesh that differs from the gateway's, or (since 0.13.0) an
installed provider outside its accepted range makes the import throw
`ClusterMeshTopologyError` (`code: 'cluster_mesh_topology_invalid'`, reason
`duplicate_instance`, `divergent_llm_mesh` or `incompatible_version`, message naming
the paths, or the installed version and the required range). llm-mesh entries check
the llm-mesh range; gateway entries check the llm-gateway and llm-mesh ranges. Ranges
are checked on the copies cluster-mesh actually resolves (llm-mesh and llm-gateway from
its own physical location, the gateway's llm-mesh from the gateway's location), release
versions only: a prerelease version never satisfies, and `+build` metadata is ignored
as npm does (`0.26.0+build.1` satisfies `>=0.22.0 <0.27.0`). An absent
provider is left to the leaf import itself.
Copies are keyed by module URL without `?query`/`#hash`: a copy loaded from another
path (nested install, `npm link`, a `--preserve-symlinks` link path) is a duplicate,
while re-evaluating the same file (Vite dev/HMR, `vi.resetModules`, cache-busting
query imports in test runners) replaces its entry and is not reported.
`verifyClusterMeshTopology({ require })` from the root is an optional, earlier check
of both providers' ranges plus the `require` list. Guard state lives on
`globalThis`, so it is per thread (each `worker_threads` worker checks its own
copies); cross-process consistency stays with install/qualification gates. Limits:
under `--preserve-symlinks`, two llm-mesh instances sharing one realpath are not
detectable without importing both; and the automatic guard also refuses an
llm-mesh-only consumer when a stray gateway with a private llm-mesh copy is installed
next to it (remove that gateway copy or align its llm-mesh).

**Consumer rules.** Every manifest that declares cluster-mesh and imports a leaf
also declares that leaf's selected peers at the qualified versions; the installed
tree must hold exactly one cluster-mesh and one llm-mesh shared with the gateway.
0.16.0 is qualified with **npm only** (flat project installs, `npm ci` from a lockfile,
and a global consumer beside a separately installed runtime); other package managers
are not qualified. The tested bundler is esbuild with `@sentropic/cluster-mesh` **and**
`@sentropic/cluster-mesh/*` (and the peer packages) externalized, which keeps the
resolution anchor at the installed package; bundling the root inline (as the API
build does) embeds no provider code. TypeScript >= 5.7 is required with
`skipLibCheck: false` (hono's declarations); with `skipLibCheck: true`, a missing
peer surfaces as TS2305 on the named import. Frozen tuple (committed lockfile):
cluster-mesh 0.18.0, llm-mesh 0.26.1, llm-gateway 0.20.1, mcp-auth 0.2.2,
oauth-verify 0.1.0, jose 5.10.0, hono 4.13.0; session mode with auth-hono 0.16.0
(llm-gateway 0.20.1's declared peer range `^0.15.0 || ^0.16.0`); the latest versions inside
every declared range are re-qualified on each release run. The previous tuple
(llm-mesh 0.21.x, llm-gateway 0.18.x) is refused, see "Upgrading to 0.13" below.

The current release target is **cluster-mesh 0.18.0, llm-mesh 0.26.1 and
llm-gateway 0.20.1** (cluster-mesh 0.18.0 is the unpublished branch candidate;
main carries llm-mesh 0.26.1 and llm-gateway 0.20.0 — see the Post-Rebase Gate in
BRANCH.md). Final sibling archive qualification
and the selected-lock integrity refresh remain release gates; the selected fixture
retains the baseline until that final refresh. The widened ranges retain the prior
qualified minors.

Release-train runs qualify the unpublished llm-mesh and llm-gateway candidates from
same-PR sibling archives validated by the CI `loadSiblings` rules (sha256, packed
identity and manifest guard, receipts packed from the current commit, no unlisted
archive) (`make -f packages/cluster-mesh/packaging.mk test-lazy-package
SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json`); a
receipt for cluster-mesh itself replaces the local pack as the qualified candidate. The
committed `selected` lockfile carries their registry URL and the sha512 of those bytes.

**Upgrading to 0.16.** Gateway 0.20.0 requires llm-mesh `^0.26.0`: upgrade both
providers in the same artifact and keep their physical llm-mesh instance shared.
Cluster-mesh 0.16.0 also accepts the prior 0.22.x / 0.19.x tuple. Prereleases
are refused.

**Upgrading to 0.13.** Bump cluster-mesh 0.13, llm-mesh 0.22 and llm-gateway 0.19 in
the same commit; npm may not error on a partial bump. Measured with npm 11.19: a
consumer keeping its own `^0.21.2`/`^0.18.0` pins fails with `ERESOLVE`, while
`npm install <candidate> @sentropic/llm-mesh@0.21.2 @sentropic/llm-gateway@0.18.0`
exits 0 after "ERESOLVE overriding peer dependency" and silently drops the old pair.
What is automatic: the topology guard runs when a leaf, loader or compose module is
first evaluated, so a skewed tree (for example built with `--legacy-peer-deps`) fails
there with `incompatible_version`, naming the installed version and the required
range, before any provider module evaluates; nothing has to be called. The registry
loaders (`modules.load('gateway')`) refuse with `cluster_mesh_module_unavailable` /
`incompatible_version` as well. `verifyClusterMeshTopology()` is an optional earlier
check for hosts that mount routes before importing any leaf.

**Upgrading to 0.16.** Cluster-mesh 0.16.0 is a minor with no runtime change from
main's 0.15.0 (the live-storage registration export is inherited): it keeps
the `>=0.22.0 <0.27.0` / `>=0.19.0 <0.21.0` peer ceilings and qualifies the
llm-mesh 0.26.0 + llm-gateway 0.20.0 train. It supersedes main's 0.15.0 (taken by
PR #664, which merged first) strictly greater than npm (0.15.0) and main (0.15.0).

**Namespace remap.** `createClusterMeshPlugin({ mounts })` mounts each enabled module
once at `mounts[namespace] ?? namespace`. A standalone gateway host passes
`mounts: { '/gw': '/' }` and serves exactly `/healthz`, `/readyz`, `/v1/messages`,
`/v1/chat/completions` and `/v1/models` (nothing under `/gw`); the product keeps
`/gw` under its own prefix.

## Available in v1

- A directory containing the local server and its attached workstations.
- Device-code issue, poll, and approve delegation through an injected application port.
- Human identity, agent identity, and memory snapshot projections that remain on their
  declared home server and are consumed by signed reference.
- Exact local mapping of attest, offboard, and SPIFFE-bundle export to injected `h2a nhi`
  command execution.
- Tenant residence resolved only through an approved-membership port.
- Deterministic workspace references in the form `ws:sha256:<digest>`.
- One active generation and one selected author per registered namespace.
- Durable registration, capacity-lease, lifecycle, and acted-receipt ports whose
  concrete storage remains host-owned.
- A reusable Hono plugin plus injectable `/session`, `/cli`, `/health`, and
  `/workspaces` namespace transports.
- One logical MCP supervisor authority per generation, expressed through an
  injected runtime port rather than a per-session server.

Tenant identity and workspace identity are intentionally distinct. `tid` is returned by
the authoritative membership resolver; it is never copied from a request workspace id.
An unresolved membership throws `TenantBoundaryError`.

## Claude session pane

After `/clear`, the pane keeps a `/rename` title copied into the new transcript or shows “Claude Code” until the first question, which stays as the name until Claude records a title.

After Escape, an armed loop stays armed until the next Stop because the plugin cannot confirm loop changes during the interrupted turn.

After `/resume`, the pane can show a blank context percentage until Claude
finishes its next answer. The plugin waits for the first completed answer
before publishing a fresh context measurement.

On return, `filled: true` on `term.gap` means the viewer gets the same host screen
and last 1,000 available history lines (all if fewer) as on a fresh open. Neither
can recover lines the host has lost. A missing screen or history page, a truncated
page or an inconsistent total leaves the warning in place.

## Central control plane

`createClusterMeshPlugin` mounts independently constructed namespace modules.
The package owns selection and fail-closed author checks; product domains,
databases, provider credentials, and concrete transports stay behind injected
ports. A host may disable a module without importing its provider implementation.

The public runtime contracts model real terminal actuation and external MCP
qualification, but this package does not fabricate those integrations. A host
must provide and qualify them before claiming PTY wake/relaunch, LOST detection,
or multi-session MCP acceptance.

Production invocation verification uses a dedicated Ed25519 key ring configured
through `CLUSTER_MESH_ED25519_PUBLIC_KEYS_JSON`. Its JSON shape is
`[{"kid":"...","alg":"EdDSA","crv":"Ed25519","publicKeyBase64Url":"..."}]`,
where `publicKeyBase64Url` is base64url-encoded SPKI DER. Malformed JSON or keys
abort startup; an absent or empty ring remains fail-closed. The audience defaults
to the local session-control URL, can be set with `CLUSTER_MESH_EVIDENCE_AUDIENCE`,
and accepts only explicit comma-separated additions from
`CLUSTER_MESH_LEGACY_AUDIENCES`. Signed evidence has a maximum lifetime of 300
seconds. Shared-secret A1 evidence is restricted to explicit non-production
qualification and is rejected in production.

## Gated seams

The public surface already defines the future federal ports. The v1 runtime fails
closed for all of them except RFC 8693 token exchange, which is available when a
binding plus policy is configured (see below):

- inter-server discovery and member revocation;
- remote signed-projection resolution;
- memory snapshot replication and purge.

Invoking one of these seams throws `CapabilityGatedError`. The package exposes no broker
HTTP route, trusted-issuer store, inter-server directory, or replication runtime.

## RFC 8693 token exchange (configured)

`createDegenerateClusterMesh({ tokenExchange })` wires the exchange client when the
binding plus policy passes its local preflight; otherwise `capabilities.tokenExchange`
stays `'gated'`. The production binding (`trust/token-exchange-http.ts`) performs an
authenticated RFC 8693 form POST with `client_secret_basic`, validates the returned
token (signature, issuer, exact audience, subject, workload `client_id`, mandatory
`act`, scope subset, TTL ceilings), and caches it for at most 60 seconds with an
early-use safety margin. `tokenExchange: 'available'` proves only this trust/egress
port: it neither delivers the MCP provider registry nor qualifies any module leaf.

## Construction

`createDegenerateClusterMesh` composes the membership, trust, wrap, device, and
tenant-boundary domains. `createClusterMeshPlugin` composes the central namespace
surface. Every effectful operation is supplied through a typed port, so the
package owns no application persistence or provider transport.

```ts
import { createDegenerateClusterMesh } from '@sentropic/cluster-mesh';

const mesh = createDegenerateClusterMesh({
  self,
  workstations,
  memberships,
  projections,
  nhiRunner,
  devices,
});

console.log(mesh.capabilities.mode); // single-node
```

## Replay guard (R24)

`@sentropic/cluster-mesh/replay-guard` is the shared, PostgreSQL-backed
single-use proof consumption capability: `createPostgresReplayGuard`
registers per-domain policies and durably consumes verified proofs
(`consume` for protected reads, `consumeInTransaction` inside the
caller's transaction for protected mutations), failing closed when the
ledger is unavailable. Callers build verified proofs from authenticated
claims through their trusted verification adapter. The R22 enrolment
integration calls `runReplayGuardConformance` as a wiring smoke test.
It supplies independent replica clients and a factory that opens a fresh
client after the primary pool closes. Production qualification exercises
separate deployed processes and database recovery.

Freshness and purge use the database timestamp. The guard qualifies each
observation against the durable high-water mark and an independent clock
reference anchored at process startup. Keep replica and database clocks
synchronized within five seconds. The guard persists the exact qualified
timestamp while holding the singleton row lock through transaction
completion. A missing clock row in an existing schema requires operator
recovery under the durability gate below.

Namespace policies are stored in the database and enforced identically by
every replica. `consumeInTransaction` accepts a session issued by the
guard's own `withTransaction`. Await all session operations before returning
from the callback. The session accepts a single PostgreSQL statement per
call, and the guard owns transaction control.

### Durability qualification — release gate

Production use is gated on explicit qualification of the backing
PostgreSQL deployment. A successful readiness check does not establish
these guarantees, and the guard must stay out of production paths until
an operator has qualified all of the following:

- durable commits: no acknowledged ledger entry is lost on failover;
- fenced primary ownership: a demoted primary cannot accept writes;
- failover and recovery without loss of acknowledged consumption;
- after uncertain recovery or backup restoration, affected proofs are
  refused until their maximum validity horizon has passed or they have
  been invalidated;
- periodic purge is scheduled in the deployment
  (`startPeriodicPurge`, or an equivalent external `purgeExpired` loop).

Asynchronous failover that can lose acknowledged consumption records
does not qualify. This gate is operational: it is documented here and
in the delivery report, and is not faked by unit or integration tests.

### Changing a namespace policy

The database row is authoritative: the first registration of a domain
inserts its policy (`ON CONFLICT DO NOTHING`), later re-registrations
only read it, and a replica whose registered policy differs from the
stored row refuses every protected call with
`ReplayGuardUnavailableError`. A policy edit is therefore a deployment
of its own, never a rolling restart:

1. Disable protected traffic and old-policy issuance for the domain.
   Drain its in-flight requests and pause all manual and scheduled purge
   workers before changing the stored row.
2. Reject all old-policy proofs at the verification boundary using a
   signed policy generation or retired signing credentials. If you can
   establish when old-policy issuance ended, you can instead keep the domain
   disabled until strictly after the latest possible old-policy signed
   timestamp plus the **new** `windowSec`. Include any future timestamp skew
   allowed at issuance. Both procedures cover proofs whose ledger rows have
   already been purged.
3. Update the stored policy and start replicas with the matching policy.
   Run `assertReady()` on each replica before enabling protected traffic
   and resuming purge. Keep the verification boundary in place for
   retired proofs.

### Metrics and purge accounting

`snapshot()` reports consumption and purge separately so a slow purge
can never be mistaken for slow protected calls:
`durationBucketsMs` covers public `consume`/`consumeInTransaction` only;
`purgeDurationBucketsMs`, `purgeRuns` and `purgeFailures` cover
`purgeExpired`/`startPeriodicPurge` only, and `purgeFailures` counts
runs that ended in error since start-up. `startPeriodicPurge` accepts
`intervalMs` in 100 ms .. 24 h. All timer handles and manual calls on the
same guard share one in-flight slot. A timer skips a busy slot and a
manual call receives an unavailable error. A transaction that aborts
after attempting consumption records unavailable for that attempt.
`ready` reflects reachability, schema shape, namespace policies and
clock state; it does not prove writability — only `assertReady()` runs
the rolled-back write probe, so readiness must not be gated on
`snapshot()` alone.

## Publication

Manual publication is forbidden. For the first release, merge the validated package,
run the `ci.yml` workflow with `bootstrap_publish_target=cluster-mesh`, then attach the
npm OIDC trusted publisher to `rhanka/sentropic` and `ci.yml`. Later releases use the
repository CI publication path.
# Stateful MCP wrapping (0.21.0)

`createStatefulMcpNamespace` from `@sentropic/cluster-mesh/compose/mcp-stateful`
wraps an existing host through the explicit StatefulMcpHost contract.
Immo installs `@sentropic/cluster-mesh@0.21.0` and `@sentropic/artifacts@0.1.3`.
Mesh declares platform `>=0.4.0 <0.5.0` as a regular dependency (qualified at 0.4.0),
so npm installs platform and its SDK automatically. A regular dependency preserves
one shared kernel and normal npm resolution without duplicating bundled code.
The host uses these mesh entries for composition, registry setup and artifacts:

```ts
import { createStatefulMcpNamespace } from '@sentropic/cluster-mesh/compose/mcp-stateful';
import { createMcpRegistry, computeManifestDigest } from '@sentropic/cluster-mesh/mcp/registry';
import { createArtifactsBuiltin, createArtifactsToolExecutor } from '@sentropic/cluster-mesh/mcp/artifacts';
```

The host owns
authentication, HTTP budgets, server/transport/session objects, ownership and
expiry rules, cancellation and close-once cleanup. The composer owns immutable
request authority, digest-bound registry/schema preflight and per-call policy
followed by live account/domain authorization.

The host's `bind` must pause new dispatch including initialize, drain old calls
to their existing deadline, register both bridge handlers on every existing
public McpServer.server, clear obsolete bearer state, disable high-level tool
updates, and register all future servers before connect. Drain timeout precedes
mutation; installation failure keeps admission closed with safe 503 responses.
The composer binds once and caches the complete host router. Mount that router
at root to retain /mcp and public protected-resource metadata paths:

```ts
const wrapped = await createStatefulMcpNamespace(modules, options);
const plugin = createClusterMeshPlugin({
  runtime, namespaces: [wrapped], mounts: { '/mcp': '/' },
});
```

The host alone sees credentials and passes sanitized SDK requests. Domain
callbacks receive verified, frozen claims/attributes and combined cancellation;
never raw requests, bearer values or an exchange capability. Claim labels must
have host-evaluated verified predicates. Protected remote access fails closed
until the separately authorized exchange integration. This release does not
activate Radar's receiver #865 or its production cutover.

Core qualification uses twelve Immo tools with Mesh 0.21.0 and its transitive
Platform 0.4.0 dependency. The qualified optional variant adds Artifacts 0.1.3,
whose platform peer range is widened to `>=0.3.0 <0.5.0`, and exposes all 27 tools
through Mesh exports.
The installed consumer lane is
`make cluster-mesh-workspace CM_ACTION=stateful-consumer ENV=test-cm-wrap`.
# Speech configuration (0.23)

`resolveClusterMeshConfig` accepts optional `speechProfiles`. The root exports
the schema and `resolveSpeechProfiles` without loading a provider peer. Import
`projectSpeechProfile` / `rebindSpeechProfile` from `@sentropic/cluster-mesh/speech`
when using the L1 `@sentropic/llm-mesh` speech contract (0.28). Existing capacity-only
configuration keeps its previous shape.
The speech entry checks `>=0.28.0 <0.29.0` and export members through the module
registry before loading the peer; older text-compatible versions receive a typed
`cluster_mesh_module_unavailable` refusal when speech is requested.

Every profile pins `schemaVersion: 1`, profile/configuration identity, trusted
tenant/workspace scope, pipeline, coordinator placement, microphone mode and
policy/egress/budget references. Each stage independently selects provider, model,
model revision, adapter/revision, placement, language/voice/region and opaque
account/resource references. There is no provider/model allowlist or default
engine. Credentials belong to gateway custody; account/resource references grant
no admission themselves. The existing agent route still selects the target/model.

```ts
import { resolveClusterMeshConfig } from '@sentropic/cluster-mesh';
import { projectSpeechProfile } from '@sentropic/cluster-mesh/speech';

const config = resolveClusterMeshConfig({
  capacity: { poolSize: 1 },
  speechProfiles: [{
    schemaVersion: 1, profileId: 'headset', configRevision: 'revision:1',
    tenantId: 'tenant:one', workspaceId: 'workspace:one',
    pipeline: 'chained', placement: 'endpoint-native', micMode: 'key',
    bindings: {
      stt: { providerId: 'local', modelId: 'tiny', modelRevision: 'sha256:PIN_MODEL',
        adapterId: 'faster-whisper-ts', adapterRevision: '1.2.1',
        placement: 'endpoint-native', language: 'fr', resourceRef: 'resource:endpoint' },
      tts: { providerId: 'local', modelId: 'espeak-fr', modelRevision: 'sha256:PIN_VOICE',
        adapterId: 'espeak-ng', adapterRevision: 'PIN_ADAPTER',
        placement: 'endpoint-native', language: 'fr', resourceRef: 'resource:endpoint' },
    },
    policyRef: 'policy:voice', egressPolicyRef: 'egress:device', budgetRef: 'budget:voice',
    allowedPlacements: ['endpoint-native'], allowedEgress: ['device'],
    requiredCapabilities: { stt: ['partialTranscript'] },
    inputFormats: [{ codec: 'pcm16-le', sampleRateHz: 16000, channels: 1 }],
    outputFormats: [{ codec: 'pcm16-le', sampleRateHz: 16000, channels: 1 }],
    maxDurationMs: 60000, maxCostUsd: 0, fallbacks: [],
  }],
});
// trustedContext comes from the existing authenticated host, catalogue and route inventory.
const projected = projectSpeechProfile(config.speechProfiles!, {
  profileId: 'headset', configRevision: 'revision:1',
  contentDigest: config.speechProfiles![0].contentDigest,
}, trustedContext);
```

Replace illustrative artifact pins with qualified immutable identities. These
names do not register an engine or certify its license, device, transport or
latency. A missing tuple is unavailable; configuration never downloads a model.

`chained` allows STT-only dictation, TTS-only synthesis or both stages.
`native-duplex` requires a duplex binding and allows independently selected STT
and TTS alongside it. Every profile has at least one active binding; capability
requirements may refer only to active stages.
Supported placement identifiers are `endpoint-native`, `browser-wasm`,
`local-companion`, `cluster-hosted` and `cloud-relay`. Coordinator and individual
stage placements can differ, including cloud STT with local TTS. Key and open-mic
are both selectable; neither configuration nor projection activates the mic.
Web-online, browser-local, h2a-style companion and hosted workers use this same
surface. Remote target attachment remains independent of engine placement.

Projection consumes the existing multi-tuple speech catalogue and negotiates
each exact identity, selectors, required capabilities and media. Trusted tenant,
workspace, policy, placement, egress and route evidence must agree. An offline
local snapshot works without an online app; network-dependent stages are refused
offline. Unknown/partial/unsupported required capabilities, ambiguous or absent
catalogue entries and unavailable routes return a reason and stage. Projection
does not allocate resources, select accounts or replace gateway admission.

Snapshots are cloned and frozen. Unknown fields, credentials/activation fields,
malformed media, duplicate identities, empty stage sets and unpinned `latest`
revisions are refused. `fallbacks` is an ordered list of explicit profile/revision
references in the same scope, empty by default. Projection never switches to one
automatically; the client must request it and obtain fresh admission/consent.

Each resolved profile carries a canonical SHA-256 `contentDigest`. Persist it
with the profile/revision selection and session receipt; projection refuses a
different or missing digest, including after reload. On configuration reload,
pass the host's retained revision history as `resolveSpeechProfiles(input,
knownRevisions)` to reject changed content under an existing scoped revision.
Retain that history across reloads/restarts; edited content needs a new revision.

Edits apply to new sessions. Explicit rebind requires the current revision,
authoritative quiescence/cancellation/reconciliation/drained-playback evidence
and a new consent revision bound to the selected profile/configuration/digest/egress
policy. A changed profile cannot reuse its old revision. Every successful
projection still reports `micEnabled: false` and `requiresSessionAdmission: true`.
It is a configuration receipt, not proof that native work was cancelled.

## LLM Mesh Composition with Decision Support

`createLlmMeshNamespaceModule` supports optional decision hosting via `{ decision: true }`. When `decision` is omitted or false, decision subpaths are not acquired.

```ts
import { Hono } from 'hono';
import { createClusterMeshModules } from '@sentropic/cluster-mesh';
import { createLlmMeshNamespaceModule } from '@sentropic/cluster-mesh/compose/llm-mesh';

const module = await createLlmMeshNamespaceModule(createClusterMeshModules(), {
  enabled: true,
  decision: true,
  createRouter: ({ llmMesh, decisionHost, context, receipts }) => {
    const router = new Hono();
    // Route handlers use loaded llmMesh and host decision capability (decisionHost) when decision: true
    return router;
  },
});
```

### Correlation & Receipt Neutrality

In test environments (such as lot 1.23 integration tests), the registration gate validates generation policy (`generationId`). Refusals produce stage `verified` with `decision: 'refused'` and code-derived `reason: 'generation_mismatch'` without emitting an `acted` stage. Invocation receipts correlate via `effectRef` convention (`receipt:${callId}:metadata`), strictly preserving verdict privacy without exposing `pass`, `score`, or `noul` values (production routing and effectRef derivation remain assigned to future host lot 2.08).

## Session-archive ledger (Lot 1)

Registration reads and writes the local SQLite ledger through one write
connection whose identity is confirmed by a header write check before any
read, and re-confirmed inside the write transaction, which re-reads every
row it writes from. The read-only connection behind `status` /
`listExistingArchives` is non-authoritative reporting only: it never feeds
a registration decision (conflict, idempotency, existing-row comparison).

The module owns page 1 of its own database. `application_id` carries a fixed
ledger format magic, written when the ledger is created and checked on every
open: a ledger this module did not format is refused and never rewritten.
`user_version` carries the confirmation nonce — the value a write connection
commits to prove that the file it writes is the file the module holds open —
and it is never restored, so it simply stays at the last confirmation. There
is no sidecar, no recovery record and no restore path: a crash during a
confirmation leaves a stale nonce that the next registration replaces.

Registrations hold an exclusive create-exclusive lock file
(`ledger.sqlite3.lock`) in the ledger directory for the whole confirmation
and registration sequence, recording the holder's pid and its creation time.
A present lock always fails busy, naming that path, the recorded pid and the
creation time; the module never reclaims one by itself, because no liveness
probe is authoritative across pid namespaces. Offline recovery is an
operator action: confirm that no registration is running, then remove
`ledger.sqlite3.lock`; the next registration proceeds normally.

## Accounts

`./accounts` keeps the families of an app where children play. An adult answers
for each child, and two people play together only while one agreement holds
between them: a yes on each side, given by the adult for a child. One no ends it
for both. The module runs in the program of the app, on an SQLite base of that
app alone, so a no closes a round at once. It keeps no e-mail, name, birth date
or free text: a nickname is one place in each of two closed lists of words. Of an
agreement that a person has ended it keeps nothing, and of whoever is erased only
the id, which is drawn, until the app has marked it outside the base. What is over,
a session or an exchange that nobody has finished, leaves with the next write.

```ts
const accounts = createAccounts({
  base, // a `DatabaseSync` that the app has opened
  path: '/api/games/v1', // where the app mounts `accounts.router`
  words: [animals.length, traits.length],
  signedIn: async (request) => (await login.readSession(request))?.userId, // `site-login` of auth-hono: see 2 below
  isInvited: (number) => invited.has(number), // the list of the owner
  allowDeviceRequest: (request) => deviceLimiter.allow(trustedSource(request)),
  changed: () => { lookAtTheRounds(); copyTheBase(); },
});
```

At each round the app asks three things. The answers come at once, from the base,
and an exception is never a yes.

- `who(request)`: the person who holds this device, adult or child, and the
  session of the device, from its cookie alone.
- `agreement(one, two)`: the name of the agreement in force between two people.
  After a no and two new yes it is another name. A round keeps the name with
  which it began, and ends when the answer is no longer this one.
- `isLive(session)`: `false` once the device is detached, signed out or too old.

### Calls of the pages

A write is JSON, 1 KB at most. `for` is the adult or one of their children, `code`
is the parent's code, and `declared: true` says that a box was ticked: this adult
has read what is kept and, for a child, « I am their parent or guardian ». The
answers are 401 when nobody holds the device, 404 for an account refusal without
the reason, 413 when the body is too long, 429 when the pairing rate limit refuses
a request, and 503 when a server dependency fails.

| Call | Who | What it does |
| --- | --- | --- |
| `GET /me` | everyone | `Person`; 404 until the first visit is over |
| `GET /friends` | everyone | `Contact[]`: who may play now, then the friends asked for |
| `POST /connections {nickname}` | everyone | asks for a friend; always 204, so nobody learns whether somebody has this nickname |
| `POST /connections/cancel {id}` | everyone | takes a request back, or removes a friend |
| `POST /session {}` | signed in | makes this device the one of the adult, for 30 days. 404 while `onlyKnown`, for whoever has not finished the first visit here |
| `POST /session/end` | everyone | signs this device out. An adult who leaves before the end of the first visit is forgotten, with their number |
| `POST /devices {}` | nobody yet | `{digits, until}`: six digits to show, for ten minutes |
| `GET /family` | adult | `Family`: the number, the people, their devices, each child's `state` (`active` or `suspended`), the friends asked for, the agreements, and `again`: some of them are to give again |
| `POST /people/me {nickname, code, declared}` | adult | ends the first visit, once the number is in the list of the owner |
| `POST /people/child {nickname, code, declared}` | adult | `{id}`: a child profile with every right off |
| `POST /people/erase {id, code}` | adult | erases a child or, with the adult's own `id`, the whole family. Keeps the affected IDs for erasure marks. Also works in a family that the owner has closed |
| `POST /people/forgot {}` | freshly signed-in adult | with both the accounts cookie and a fresh site sign-in for the same adult, ends family sessions, agreements and child grants. Existing suspensions stay in effect. The owner must accept a new number before the adult registers a new code and opens devices again |
| `POST /devices/attach {for, digits, code}` | adult | the device that shows these digits is now the one of this child, for 90 days |
| `POST /devices/detach {for}` | adult | signs out every device of this person |
| `POST /connections/digits {for}` | adult | `{digits, until}`: six digits to read to the other adult. No code: they open nothing, and the yes of this adult asks for it |
| `POST /connections/accept {for, digits, code}` | adult | the first yes, and `{id, back}`: two digits to read back. When one adult answers for both, the agreement holds at once, without `back` |
| `POST /connections/confirm {for, id, back, code}` | adult | the second yes, within ten minutes of the six digits |
| `POST /connections/refuse {for, id}` | adult | the no |

Whatever opens something asks the parent's code, and so does an erasure, which no
new yes undoes. Stopping never asks it: a phone left open can only close. Five
wrong tries lock the adult until an hour has passed since the first one.

### Parental host transactions

Set `mode: 'managed'` and mount `accounts.router` when the host owns parental
approval. Managed mode omits `POST /people/child`, `POST /devices`,
`POST /devices/attach` and `POST /devices/detach`. The other documented routes
remain available, including sign-in and sign-out, family reads, adult setup,
recovery, erasure and connections. The default `mode: 'router'` implements raw
pairing with a parent code and device digits. Use managed mode when the host
requires notice acceptance and device approval as conditions of pairing.

`accounts.parental` takes session IDs derived on the server from the caller's
cookie. Use the confirmation and device hooks to validate and consume claims, digits and
device-bound approvals alongside the accounts writes in the same SQLite
database. Recheck eligibility, request expiry and purpose inside the hooks.

Set `childRights` to the application's stable right identifiers, for example
`['scores', 'stars']`. Rights default to off, and unconfigured names cannot be
granted or used. The identifier `all` is reserved for withdrawal. Use
`acceptNotice(session, target, decision)` to record the current notice for an
active child, including a child created by the raw router or an older schema.
It needs the parent's code, the current notice version, a guardian declaration
and the expected child revision. A new acceptance advances the revision and
keeps existing devices, agreements and grants. A suspended child needs `resume`
with the current notice, and starts again with every grant off.

Use `useRight` for synchronous private data operations in the same SQLite
database as the final revision check. Reads skip account cleanup and snapshot
notification. Row writes still trigger `changed` after commit. `onlyKnown`
blocks `useRight` while the host has closed admission. Record withdrawals and detachments in
the supplied synchronous stop hooks, then acknowledge durability through the
host's stop protocol. Set the child cookie with `accounts.childCookie(secret)`
using the server-only `redeemDevice` result. The cookie is `Secure`, `HttpOnly`
and `SameSite=Strict`, with `Path=/` and a 90-day child lifetime. On a shared
origin, give each instance a different `cookieName` starting with `__Host-`.

### What the app owes

1. Refuse every write whose `Origin` is not exactly its own, before the router.
   Pass it `cookie` and `content-type`, and give `set-cookie` back to the page.
2. A sign-in that lives five minutes at most, `sessionTtlSeconds: 300` for
   `site-login`: the session of this module takes its place. Once `POST /session` has
   answered 204, the app ends the sign-in, by `POST /auth/logout`. Until then its
   cookie lets the device in again, even after `/session/end`, and makes somebody new
   after an erasure. For `/people/forgot`, require the adult to authenticate again
   before the request and end that fresh site sign-in after successful recovery.
   The route that gives the e-mail to a page stays closed.
3. The list of the owner outside the base: a copy that is put back then brings no
   family back. A number that leaves the list closes the whole family: its devices
   stay signed in, and no agreement holds. Look at the rounds after each change of
   the list. A number of the list is never drawn for somebody else.
4. Look at every open round when `changed` is called, and again every few
   seconds: a call can fail, and a session can end by itself.
5. One program on the base. The six digits and the wrong tries are in its memory,
   and a restart forgets them. The clock of the machine must not go back: a session
   and six digits would live longer. The accounts schema is at version 6 in
   `user_version`. Older accounts binaries refuse this schema. The migration
   discards old same-family agreements because those records may reflect
   automatic consent. Agreements across families are retained. Version 6
   preserves earlier score and star grant timestamps and notice history.
6. `withdrawAll(base, suspensions)`, before `createAccounts`, each time that the base can be
   older than a no: a copy, or a file that somebody has put back. No device comes
   back, and no yes, including within a family. Pass the trusted suspension marks
   `{childId, revision}` that may be missing from the copy. Journal full withdrawals
   as suspensions, separately from single-right withdrawals and detachments. When
   uncertain whether a child resumed, replay the suspension. Keep a restored managed
   host closed until its suspension journal and erasure marks can be reconciled.
   Discard all saved pending approvals, claims and revision-bound credentials on
   restore. Compare revisions only within one running database history.
   Adults sign in, reopen active children's devices and agree again. `again` shows
   agreements for which a new answer can be given. Whoever was erased after the copy goes again too, but not
   by this call: see 9. An adult who was still waiting for the owner gets a new
   number. With a new base, every family starts from the beginning, and the list too:
   its numbers belong to nobody any more. The notice says it.
7. A stop that was not an ordinary one makes no base older: the file has every
   write. To tell it from a file that was put back, draw a mark each time that
   `changed` is called, keep it in the base at once, then write it beside the
   copies. At the start, the same mark in both places says that this file is the
   living one. In doubt, if they differ or that place does not answer, call
   `withdrawAll`. Each copy says in its own file that it is a copy: its mark can
   still be the right one when the mark of a later no has not left. A start on a
   copy calls `withdrawAll` too, except on the last copy of an ordinary stop: a
   token beside the copies names it, and serves once.
8. Provide the current `noticeVersion` for `accounts.parental`. Give each new notice
   a unique version. Confirmation,
   active-child acceptance and resume keep the version and acceptance time for each child. Keep the matching
   notice text with its dates.
9. A mark outside the base for each erasure. Without it, a copy that is put back
   brings the person back, and an adult who has left with the whole family will not
   ask again. It is an empty file beside the copies, named by the id: 16 drawn
   characters, letters, digits, `_` and `-`, which say nothing of anybody. Persist
   every ID returned by `erasedIn`, including children of an erased adult, to drive
   host-data cleanup as well as account replay. The marks stay longer than any copy.
   Nothing here tells a false mark
   from a true one: whoever can write in that place can erase anybody, a family with
   its adult, at the next start and without a trace. So only the key of the service
   may write there.
   - After an erasure, write the mark of each id of `erasedIn(base)`, and answer 204
     once it has arrived. If it has not after a few seconds, answer 202: the person is
     gone from the game and from the base, but not yet from what can be put back. Try
     again until it arrives, also after a restart: the base keeps the id until
     `eraseAgain(base, [id])` says that its mark is there, and no time takes it away.
   - At each start, wherever the base comes from, read all the marks, then call
     `eraseAgain(base, ids)`: whoever has come back goes again. Until then, nobody
     plays, no yes is taken, and no copy leaves. Twice, or for an id that is not in
     the base, it changes nothing. Look at each name first, since anything can be in
     that place: if one id has another form, the call throws, and erases nobody.
   - One case stays open: the base is lost while the place of the marks does not
     answer, before the mark has left. The person comes back with the last copy, and
     the adult has heard 202, not 204.
   - For host tables in this database, use a cascading foreign key to `person` or
     configure `onErase(ids)` and pass the same cleanup to `eraseAgain(base, ids, onErase)`.
     Replay expands older adult-only marks to children present in the copy. Hooks run
     inside the accounts transaction. Use `onRecovery(ids)` to remove pending host
     approvals or write a durable handoff record. A throw rolls back the transaction.
     Cleanup in other stores needs a durable outbox and retry before completion is
     acknowledged. Wrap the erase route at the host boundary to implement that
     acknowledgement and the 202 fallback.
10. Rate-limit anonymous pairing before issuing codes. In router mode,
    `allowDeviceRequest` must enforce a per-source budget below the shared pool
    of 100 waiting codes per ten minutes. Without the callback the route returns
    429. Derive the source from trusted ingress metadata and ignore caller-supplied
    forwarding headers. Set the host's aggregate budget and rate-limit its own
    pairing endpoints in managed mode as well.

### What the screens owe

1. A parent types only the digits that they read themselves on the device of the
   child: those that somebody sends them open the device of somebody else. The
   device is the one of the child only when the phone of the parent has answered
   204. After a refusal, sign the device out and show new digits: another invited
   adult may have typed the first ones. Then the device shows the nickname of the
   child, and the one of the adult, who is among the friends.
2. `confirm` in `Family` shows the nickname of the other side, and whether it is a
   child or an adult, before the two digits are typed. No digits to type means no.
3. The rule of the code, before it is chosen: four digits, not four times the same
   one, nor four in a row.
4. Ask twice before an erasure, even with the code. After 202 instead of 204, say that
   the person is gone from the game and that the service does the rest by itself. Do
   not say « try again »: a second try gets 404, or 401 once the whole family has left.
5. Two people of one family who agree again need one adult: the page takes the six
   digits and types them itself, and asks the code once.
6. In `GET /friends`, the `kind` of a request that waits says nothing, since nobody
   tells who has this nickname: do not show it.
7. After `withdrawAll`, `again` in `Family` is `true` for each adult who had an
   agreement in force. It is `false` once each of them is given again or refused.
   One no is enough, from either side. A yes is needed on each side, and inside one
   family its adult gives both at once. Absent means `false`. In
   `people`, `withdrawn` has the people who wait for an answer; whoever is in
   `friends` too is halfway, one yes of two. An entry also goes away without an
   answer, and `again` with the last one: while the owner has closed one of the two
   families, and for good when one of the two people is erased. Beside each of them,
   the page offers the six digits, as for a new friend, and the no:
   `/connections/refuse {for, id}`. The digits are given for the member,
   `/connections/digits {for}`, never for the person who waits.
   The page never agrees by itself, and does not say « you had agreed »: the base can
   be older than a no, so somebody who was refused since can be there too. A child
   sees nothing of it.

### Who may stop the app

`createStopList` is for an app that one person of a short list may close, alone,
and that two different ones open again. It never asks the base, which can be what
is wrong that day, and whoever is in the list needs no family.

```ts
/** Who has signed in less than a minute ago. `authTime` is in seconds. */
const signedInNow = async (request: Request) => {
  const session = await login.readSession(request);
  return session && Math.abs(Date.now() / 1_000 - session.authTime) <= 60 ? session.userId : undefined;
};
const stopList = createStopList({ signedIn: signedInNow, isListed: (id) => list.has(id) });
```

- `await stopList.here(request)`: `{id, listed}` for whoever `signedIn` names, or
  `undefined`, also when it fails. The `id` is the SHA-256 of the opaque id of the
  sign-in, 43 characters in base64url. The page shows it to this person alone, who
  sends it to the owner for the list.
- The app has to meet one condition: this `signedIn` names nobody a minute after
  their sign-in. The one of `createAccounts` does not meet it: it names them for as
  long as the session of `site-login` lives, and this session begins at the return, up
  to ten minutes after the sign-in. A phone left open could then stop the app, or
  count for one of the two who open it. So the list has a function of its own, which
  compares `authTime` with the clock and takes 60 s at most. Nothing here looks at a
  time: the app has a test of its own, from the sign-in to the stop, where a cookie
  that still lets a parent in neither stops nor opens anything after a minute.
- `stopList.areTwo(first, second)`: two different people, both in the list now. It
  looks at no sign-in: both `id` come from `here`, never from a page. The app keeps
  the first one in memory, for ten minutes, and forgets it at a new stop.
- The list is a setting, read again at each question. One that cannot be read has
  nobody, and it never has an `id` of another form.
- « Closed » is kept outside the base: no restart, lost volume or older copy opens
  the app. The sign-in still answers meanwhile, and no journal has an `id`.
- While it is closed, a parent still comes in, to refuse or to erase. `onlyKnown`, an
  option of `createAccounts`, is asked in the transaction of each `POST /session`.
  While it says yes, an adult whose first visit is over comes in, and nobody else: a
  stranger gets the same 404 as whoever was erased or has forgotten their code.
  `letIn(person)` has the `id` of this adult, in the same transaction: what the app
  writes there in its own tables is kept with the sign-in, or not at all.
- Whatever the call, no person is created then, and no device of a child is opened:
  `POST /people/me`, `/people/child`, `/devices` and `/devices/attach` get a 404
  too, and use up neither the six digits nor a try. The other calls are as before: a
  yes is still taken here, and the app holds it back itself.
- Two accounts can be one human, and Google can let somebody in without a password
  on a phone where it is open. So the list has people of different homes.

The relations are also written in the language of engram, in
`src/accounts/families.yaml`; a test compares them with the tables.

## Workstation subpaths (0.37.0)

Version `0.37.0` completes the PR-S-CM2 takeover on top of `0.33.0`:
- `./workstation/enrolment-client` replaces the `0.33.0` thin rewrites with
  verbatim moves of the h2a auth stack (`auth-token`, `oauth-pkce` with
  loopback receiver/refresh grant/ID-token validation, `refresh-lock`,
  `enroll-flow`, `publish-errors`, `publish-config`, `remote-profile`,
  `bind-decision`, `workspace-binding`, `keyring`, `node-key`) keyed per
  issuer/federation/resource and per-cluster enrolment record.
- `./workstation/link` provides a node-role adapter over `createTrunkLinkOwner`
  plus the moved `catalogue-watch`, `catalogue`, `catalogue-plan`,
  `exclusions`, `share-allowlist`, and `authority-ids` modules.
- `./workstation/run-proof` adds the 10-field tuple verifier, Linux `/proc` +
  macOS `sysctl`/`ps` OS evidence readers, and Claude (V11) / Muse (V12) /
  generic CLI qualification manifests.
- `./workstation/consent` adds the D5-hardened physical-human prompt engine
  (flush type-ahead, Enter/default deny, displayed-code approval), `/h2a:rc`
  line recognizer (V14), token-free banner/URL builder (V15, no QR), and
  Sentropic workspace-link resolver. `./workstation/consent/tty` isolates the
  POSIX `/dev/tty` opener so `./workstation/consent` stays browser-safe.
- `./workstation/runner` adds the V8a record-driven and V8b consent-scoped
  runner controller.

`./workstation/process-pilot` exports `@experimental` interface declarations
(`HarnessHooksPort`, `PtyBackendDriverPort`, `ClusterMeshWorkstationPilot`, and
supporting types) with no runtime consumer yet.

Package-level `engines.node` remains `>=24.15.0 <25.0.0 || >=25.9.0` solely for
the `node:sqlite` subpaths; `./workstation/*`, `./trunk`, and
`./node-enrolment/wire` use only Node 22+ built-ins.

## cluster-mesh accounts

`cluster-mesh accounts` tracks local subscription usage for the tools
`agy`, `claude`, `codex`, `muse` and `vibe` in a private local store.
`use <tool> "<name>"` makes a registered seat the active one whose usage
`refresh` reads: `agy`, `claude` and `muse` through their usage command,
`codex` through its rollout journals. `vibe` is recorded, not read.

- `add|use|forget|rename <tool> "<name>"` registers and binds seats.
- `refresh` measures every active tool and exits `3` when any active
  tool could not be measured. It prints one line on the error output as
  soon as a tool is read, with the tools still being read; the listing
  follows on the standard output.
- `record <tool> "<name>" <period> <used percent> <observed ISO time>
  [reset ISO time]` stores a manual reading (for `agy`, prefix the
  period with `<gemini|claude-gpt>/`); `denied` and `login-required`
  record those outcomes instead of a reading.
- `share <tool> "<name>" <on|off>` controls whether the MCP reader
  shows the real name or only `account N`.
- `mcp-access <on|off>` gates the read-only `cluster_mesh_accounts`
  MCP tool. Only `cluster-mesh accounts mcp` serves it, over stdio: the
  h2a server neither lists nor answers it. When
  access is off, its answer names the command to run:
  `cluster-mesh accounts mcp-access on`.
- `--json` prints the same snapshot as the text listing, machine
  readable.

When a tool cannot be read, the listing, `--json` and the MCP answer
show one short reason from a closed list — not installed, did not
answer in time, ended with an error, or answer not understood — with
the command that was run. Raw tool output and paths are never shown.

## Terminal input during recovery

When a slow reader misses output, the workstation can replace it with a
screen at host sequence **K**. It sends `term.gap` with both bounds set to
K−1, then `term.opened` and the segments of `term.out` at K. The marker
places the cursor just before the screen. If no usable screen is available,
the workstation sends the original gap and replays the retained output.

The workstation's input boundary proves **dispatch**. It reopens when the
link accepts the final segment at K, or the retained head on fallback.
Credit cannot confirm that the page has applied those bytes. The protocol
has no acknowledgement for screen application.

The page must disable typing on `term.gap` and keep it disabled until the
terminal finishes applying the complete screen at K. Wait for the terminal
write callback, even if every segment has arrived. A sender outside the
page must enforce the same rule and withhold ordinary input if it cannot
confirm application. A key refused with `channel-not-ready` stays refused
when retried with the same `inSeq`.

The workstation makes one exception to its dispatch check for **Ctrl-C**.
Only a `term.in` from `origin: "user"` containing exactly one byte (`0x03`,
base64 `Aw==`) qualifies. If a program requires two presses, each needs its
own `inSeq`. Both can pass during the same recovery through the usual lease
queue, authorization checks and input log. Retrying a sequence never writes
the byte twice. The page still controls when it can send a key.

## Read-only reviews from the stp conductor

Connect with your Mistral subscription using `stp login` or `/login` in stp.
For an API key, use the hidden prompt in `stp key` or `/key`.
Use `stp models` or `/model` to see which Mistral models are ready.

stp needs four optional peers of cluster-mesh: `@sentropic/chat-core`, `@sentropic/llm-mesh`, `@sentropic/llm-gateway` and `@sentropic/bash`. They stay optional because a server host of cluster-mesh installs only the ones it uses, and must share one llm-mesh copy with its gateway. When some are missing or too old, stp names all of them at start and prints the `npm install` command with exact versions. Without bash alone, it goes on without its shell. The oldest versions it accepts are in `stpPeers`, in the manifest.

Launch stp with `h2a run stp`. The detached llm-gateway service uses an encrypted keyring under the stp state directory and stays up while any stp client or request is active. The service shuts down after the configured idle period once both are gone.

The pane's bash tool reads the workspace and runs without network access. In auto mode a script that exits with zero saves up to 32 changes: text files, moves, deletions and new folders; a script that fails saves nothing. Elsewhere, and for turns that the owner did not type, its writes are dropped at the end of each call. Use the Git tool for repository history. The pane records tool results in the session journal.

Launch the conductor with `h2a run stp` and pass `--conductor` to the stp profile in the main clone on Linux. Give the current pane the conductor seat through Swarm. A previous address cannot start reviews.
Use `${XDG_CONFIG_HOME:-$HOME/.config}/sentropic/stp/config.json` and separate UTF-8 briefs of at most 65,536 bytes. Own each regular file, use mode 0600 and avoid symbolic and hard links.
Replace both model IDs with exact ready catalogue IDs, set the paths and choose a UTC cutoff. Use a dedicated linked worktree on a named branch outside the main checkout and temporary directories.

```json
{
  "defaultModel": "conductor-model-id",
  "loop": { "allowPaid": true, "tokensPerHour": 600000, "tokensPerDay": 6000000 },
  "conductor": {
    "jobs": [
      { "id": "review-001", "worktree": "/home/me/lanes/review", "brief": "/home/me/briefs/review.txt",
        "model": "worker-model-id", "turns": 5, "tokens": 80000, "minutes": 4, "until": "2027-01-31T23:59:59Z" }
    ]
  }
}
```

The pane displays the file date, list and total token allowance in English or French. It starts the first unclaimed, unexpired review when the seat covers its duration. Each ID runs at most once while pilot state is retained. Maximum limits are 30 turns, 600,000 tokens and 180 minutes.
Enable `loop.allowPaid` explicitly for gateway calls, including the conductor's own calls. These calls and full job reservations share the clone's hourly and daily token ceilings. The worker also enforces its worktree budget. A receipt settles reported usage. A confirmed refusal before the first call releases the hold. Missing usage or a crash leaves it charged.
Before claiming an ID, the pilot checks the gateway catalogue and account status. A job whose model is unavailable is refused before the worker launches.

The pane shows progress, the receipt and the audited answer. The model reads the answer as quoted third-party text. Pane input, mail and repository files cannot authorize jobs. The list is unsigned and another process under your account can change it.
Seat loss, `/loop off`, Ctrl-C or closing the pane requests a stop and prevents further launches in that pane. Restart after changing the list or to resume. Inspect an interrupted job with `cluster-mesh-lane status --name review-001` before assigning a new ID.
