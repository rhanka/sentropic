# Changelog

## 0.62.1

- Bulk comment pages share one storage root, batch child queries and reuse coverage and authority reads.
- Comment listings check shared coverage ancestors once per listing query.

## 0.62.0

- `cluster-mesh cluster enroll` links this workstation to a Remote site: sign-in in a browser or on a phone, a code, then the approval with a passkey. Without an option it uses the production site; `--site <https origin>` names another one.
- The command refuses to replace the link to another site without `--replace` and a typed agreement. Running it again renews the link. A refused or unfinished enrolment keeps the present one.
- `h2a remote up`, the automatic start and `cluster-mesh remote run` read this link. `h2a remote down` comes before a new enrolment.
- A site that publishes a workstation profile asks for the sign-in of the workstation. Update the site before the workstation.
- Before it shows a sign-in address, the command asks the sign-in service whether it accepts this workstation. If not, it shows no address and gives the client, the resource and the sign-in service to tell the operator, in English and French.
- When the site refuses a ceremony because its sign-in service is unavailable or the workstation sign-in is refused, the command says so and tells what to do, in English and French.
- The `comments` and `feedbacks` modules accept cluster-mesh 0.62.
- A refused MCP call now tells the client which argument is wrong and which rule it breaks.

## 0.61.1

- `stp` checks the packages it needs at the start of a command, and names all the missing or too old ones in one message, with the command that installs them.
- `accounts refresh` prints each tool as soon as it is read, with the tools still being read.
- The Codex reading accepts a count sent before any limit, a journal whose last count is far from the end, and tool calls whose arguments look like limits.
- A lane no longer slows down at 6 GB of memory; its limit stays 8 GB.
- `stp` reads the answers of the Mistral 5 models, which hold thinking and text apart, with llm-mesh 0.38.27.
- `stp -c` resumes the last conversation that holds a message of yours and shows it. A turn without an answer stays in the conversation.
- Sign-in to Mistral says what stopped it. The offline bash tool names the files that it did not keep, and the trust message gives the gesture, in English and French.
- The Remote agent no longer loads the commands of the memory module.

## 0.61.0

- The owner can share sessions again from a phone: a passkey registered with the code of `autostart` signs the exact list shown. A withdrawal of these shares needs no key.
- `h2a remote status` shows the fingerprint of the phone key.
- `@simplewebauthn/server` becomes a dependency.
- The account reader belongs to cluster-mesh alone: `cluster-mesh accounts` and its own MCP server `cluster-mesh accounts mcp` serve it. The h2a server no longer lists or answers `cluster_mesh_accounts`.
- The `comments` and `feedbacks` modules accept cluster-mesh 0.61.

## 0.60.0

- Remote runs as a user service of its own, `sentropic-remote`. `sentropic-mesh` no longer runs or lists it. Run `h2a remote autostart --confirm autostart` once after installing the unit: a former choice is not carried over.
- `autostart` saves the pairing of a running agent when none is saved, replaces an agent started by hand while keeping its shares, and opens Remote again after `down`, even an interrupted one, with no share. If a step fails, the former state stays. It accepts the Remote sites of Sentropic only.
- `autostart` shows a permission code: ten characters, one use, 14 days. It authorizes one phone, whose key then lists and shares the sessions of the workstation; `h2a remote status` shows the fingerprint of that key. It also shows the name of a pairing it saved, and says when Remote returns at login only.
- A returned share keeps every right it had, answers to question cards included. The end date of a site only pauses an automatic agent.
- `h2a remote status` shows the version, the start time and the site of the agent, and how many shares came back.
- `accounts` reads the present answers of agy, Claude Code and Codex. A reading that fails says why in a few words. The MCP tool is named `cluster_mesh_accounts`.
- `stp logout` and `/logout` remove the Mistral account of this workstation after a confirmation. Sign-in says what went wrong, and when a key expires.
- Accept auth-hono 0.20 and auth-ui 0.10 as optional peers.
- The `comments` and `feedbacks` modules accept cluster-mesh 0.60.

## 0.59.0

- The `stp` workstation host launches from h2a. It uses a private llm-gateway
  service with a Mistral API key and exact model, account and route grants.
  The terminal still requires `@sentropic/chat-core` 0.3.7 or newer in the
  0.3 series. Earlier journals can continue on a supported model.
- The bash tool runs offline in a fresh memory overlay for each call. In a pane
  that may act, exit zero saves up to 32 checked changes to the folder. The Git
  tool and caged reviewer remain available.

## 0.58.0

- The workstation `accounts` command records declared subscription usage by account and window. Local MCP clients can read the roster after the owner grants access.
- The `comments` and `feedbacks` modules accept cluster-mesh 0.58.

## 0.57.1

- Shared conductor terminals carry the role from the workstation seat in the Remote catalogue, including across conversation changes.
- After the agent restarts, a conductor whose session already reconnected may appear without its role until the seat is given again.
- The Comments module supports `@sentropic/comments` 0.6 alongside the previous supported versions.
- When downgrading to cluster-mesh 0.57.0, downgrade `@sentropic/comments` to 0.5.1 as well.

## 0.57.0

- The new `./security` entry offers per-account rate limits and suspensions. `admit` returns a permit or a refusal. Hosts can save the permit and report a bad result with `strike`. Database unavailability is retryable after five seconds.
- Counting reports lengthen suspensions, up to an administrator reopening the account. Steps stay remembered after a suspension ends. Administrators can use `cancel` for false alarms and `lift` to reopen while remembering the step.
- `resolveSecuritySettings` validates operator settings against the application’s limits, including hourly quotas. Memory and PostgreSQL stores support host-triggered `purge`. PostgreSQL installation assets are listed in `assets/storage/postgres/security/manifest.json`.
- `state(account)` gives the current suspension and the duration or administrator requirement for the next counting strike.
- `matchSecretRule` is exported by `./security`, and reads a text of several MiB once for each rule.
- Shared secret masking handles long token runs and preserves text immediately before a masked JWT.
- Remote `down` and `kill` confirm the original worker's exit when its stop reply is lost, without signalling a replacement worker.
- The `comments` and `feedbacks` modules accept cluster-mesh 0.57.
- The `./workstation/publish-client` entry exposes the publishing helpers without loading the enrolment ceremony.
- A phone can send pictures, PDF, text and Office files to a shared Claude or Codex conversation: four files per message, 10 MiB each. The workstation checks each file, keeps it in a private folder for the life of the share, at most 24 hours, and names it in the message. Other tools offer nothing. An older site or workstation ignores this.

## 0.56.1

- A question that Claude asks before anyone opens the conversation can now be answered from the phone. It stays answerable for as long as it is open in the terminal, past the ten seconds that Claude gives to a hook.
- The `claude-live-text` module does this alone and works with a reader of 0.55.12 or 0.56.0. Update the plugin that carries it, then run `/reload-plugins` in each session that is already open.
- When the agreement changes while the question is open, the question is offered again under a new request ID, and an answer to the former one is not taken.
- After `/clear` or `/resume`, questions can still be answered once the new conversation is shared. The other requests stay in the terminal.
- The sharing agreement says that a phone answers questions with an option or in the person's own words.

## 0.56.0

- New entry `./domains`: people show what an app publishes on their own domain name. The app gives the DNS lines to add; one label in the DNS is the address and the proof, and decides which account holds the name.
- `createDomainRegister` keeps each name from the request to its end, with DNS checks at planned times, one named problem, and limits on names and requests. Stores: memory and PostgreSQL (`assets/storage/postgres/domains/001-domains.sql`).
- `createDomainsDns` reads the DNS, `createIngressRoutes` lists, creates and deletes one Kubernetes Ingress per name, and `readCertificateEnd` reads the end of the certificate on the entry point.
- The `comments` and `feedbacks` modules accept cluster-mesh 0.56.

## 0.55.12

- New `cluster-mesh pages follow` command: signed questions to Pages every 15 seconds; when a comment of the page owner waits on the page, one fixed notice is stored in the session h2a inbox (printed too, with `--once`, when it is written).
- Before the first question the command checks the h2a store, the instance and its key and dry-runs the send; a refused start prints a fixed code and never the key. When Pages has not accepted the key yet, it prints the public key and the `artifacts_comments_follow` call to make.
- The command always ends by itself: after `--once` and its receipt, after 110 minutes at most, or at once on SIGTERM, SIGINT or SIGHUP. No new secret and no new dependency: questions are signed with the session h2a key.
- New `h2a remote on --all` and `off --all` entry points: one question lists every running session, one typed code shares them in one write, and nothing is shared from an incomplete list or when a session changed meanwhile. Stopping all of them asks nothing and waits for the agent's answer.
- New `cluster-mesh portfolio` command: a private record on the workstation holds your portfolios, their repositories and the roles, in your order. `import` fills it once from the list and the h2a layout, `export` and `check` keep them equal, and the other words change it. The command is also exported as `@sentropic/cluster-mesh/workstation/portfolio`.
- Shared sessions can carry their portfolio, repository, order, role and parent to your Remote pages. Nothing of this leaves before `portfolio names on` and its typed code, and `names off` removes it. Folders and conversation identifiers are never sent. These fields arrange the display and give no right.
- `on --all --confirm on --live-chat` shares every session as a conversation when its tool can be read, for every tool, with one typed code. The others are shared as terminals, with the reason. Without `--confirm on`, the command prints a preview and changes nothing.
- Chat with Codex, Vibe and Muse, in their tested versions: read the conversation, and send one plain line once the turn is over. Their questions and permissions stay at the workstation.
- New `remote-control/kept-folders` file: sessions of the folders it names are left out of `on --all`.

## 0.55.11

- Require Engram `>=0.38.0 <0.39.0` and pin Engram 0.38.0 in development. Engram releases before 0.38.0 keep the former contract digests.
- Workstation memory needs no rebuild: `session.db` records no contract digest, so this release opens it as it is. Update cluster-mesh and Engram together. Do not move or delete the memory folder or its files: without `session.db` the service starts an empty memory, and without `enrolment.json` it records nothing.
- A governed memory store in PostgreSQL, or a backup of one, written under the former name is refused when it is opened (`Postgres storage configuration`). Only that store must be rebuilt: the session journal in the same schema is still valid, so do not drop the schema.
- An event stored by an earlier version and sent again unchanged after the update answers 409 instead of `duplicate`. The stored event is kept, and the workstation hooks do not send it again.

## 0.55.10

- Refuse `on` and `autostart` while a Remote agent too old to read the current share list is running. A running agent now advertises the highest share list version it reads (`reads: 5`) in `.runner.lock`. `off <session>` under such an agent is never refused: it stops every shared session, in a version 1 empty share list the older agent can read, and says so. `down` and `kill` are unchanged.
- Keep a repository's durable workspace id under hostile git settings and on SHA-256 repositories: the root-commit read pins `trailer.separators=:` for that one command, 64-digit commit ids are kept whole, and a 64-digit `Rewritten-From:` value replaces the own id like a 40-digit one.
- Keep a repository's durable workspace id after its history is rewritten: a root commit whose message ends with exactly one `Rewritten-From: <old commit id>` line counts as the old id. The read also pins `--encoding=UTF-8`.
- Stop sending a withdrawn session's title, label, state and presence: the catalogue rechecks shares when a coalesced update leaves, while a list waits for credit, and before each remaining part of a list already started (the started list ends without that row).
- Refuse a key whose share is withdrawn during its input-log flush instead of typing it; the log entry settles as refused.
- Decide a withdrawn share by an unlocked read, without the lock's disk flush, so the withdrawal notice is no longer delayed by two flushes; an allowed effect still takes the lock.
- Send each open channel its withdrawal notice before the client cuts its own link on a disabled stop.

## 0.55.9

- Rename leftover identifiers to Engram. No behaviour change.

## 0.55.8

- Read the current Claude model and effort of an open session and change them for that session only, from Remote. Saved defaults stay unchanged. The change needs a terminal host that supports guarded writes; other hosts report that it is unavailable.
- Refuse a change while Claude works, shows a card or a menu, or while a person types. Report a change as applied only after the session transcript and screen prove it.
- Answer several questions of one Claude request from the phone, with free text and multiple choices, within the time left on the live link.
- Keep the detail and the answer controls of a permission request that quickly follows another wait. Earlier versions could show only a generic card.
- Keep a Remote conversation open when Claude rewrites its status during a read. Earlier versions could close it as refused.
- Read a page of comment threads or replies with a fixed number of database statements. A page of 100 took more than 1,300 before and takes at most 17 now. Rights, order, cursors and stored data are unchanged.

## 0.55.7

- Keep the private details of a Claude permission request when the reader renews its lease while the request is being admitted.
- Store consent and renewal in separate private files. Older readers and plugins keep the previous single-file behavior.
- Remove a private preview that lands on disk while sharing stops.

## 0.55.6

- Let hosts register a Focus artifact checker to match their builder. Fall back to the host's `focus-kit/validator.mjs` when no checker is registered. Pass the resolved image directory to Focus checks and surface host warnings. Let the host decide report renderer support and preserve UTF-8 across worker output chunks.
- Export a read-only conductor view for h2a panels. Report the live seat holder and its proven terminal, including hand-relaunched Muse sessions. Use one registry snapshot per call and emit no stderr diagnostics or trace spans.
- Stamp direct stdio presence with the kernel-observed birth of the published PID. Refresh the local row before replacing its session ID so a change in procfs readability does not block reconnection.
- Use the captured shim birth for central attachments. Preserve a valid seal across session refreshes and return a retryable error when the refresh cannot keep or regenerate it.
- Give central startup the existing bounded governance-lock wait when validating or capturing the legacy claim cutoff. Managed presence heartbeats publish timestamp-only updates without governance-lock disk syncs.
- Keep accepting phone messages and permission answers after eight hours of continuous Remote link. Lease deadlines now follow each authority renewal, and a suspend during a renewal still ends control.

## 0.55.2

- Bind Remote conversation consent to the selected tool and source. Require a current matching owner for live reads of a pinned Claude conversation.
- Ship opt-in capture witnesses for Gemini, Antigravity, Muse and OpenCode. Structured capture requires a verified installed capability and witness.
- Keep the verified capture source stable across grant renewal, and reset the old grant’s prompt, spool and read leases.
- Bound detached witness work and apply Muse loss markers only to verified main-session hooks.

## 0.55.1

- Relicense the package under Apache-2.0 and include the release notice.

## 0.55.0

- New entry `./accounts`: `createAccounts` keeps the families of an app
  where children play, on an SQLite base of that app. An adult answers
  for each child, and two people play together only while one agreement
  holds between them: a yes on each side, and one no ends it for both.
  It gives the calls of the pages, and three answers for the service of
  the app: `who`, `agreement` and `isLive`.
- Managed accounts mode keeps sign-in, recovery, erasure and connections
  available alongside host-owned child creation and pairing. Active children
  can renew a notice without losing devices or agreements. The host configures
  right names and can use a distinct session cookie on a shared origin.
- A child never signs in: an adult opens the child's device with six
  digits. Two adults agree with six digits one way and two back, so
  digits that somebody overhears open nothing.
- No e-mail, name, birth date or free text is kept, and nothing of an
  agreement that a person has ended. An erasure asks the parent's code.
- `withdrawAll` is for a base that can be older than a no, a copy that is
  put back for instance: no device and no yes comes back with it. `again` in
  `GET /family` then asks each adult for the agreements that were in force,
  until all of them are given again or refused.
- `erasedIn` and `eraseAgain` are for the marks of the erasures, which the
  app keeps beside its copies: whoever is erased does not come back with a
  copy. A mark is the id, drawn, and nothing else.
- Erasure records every affected family member. Restore can replay suspension
  marks, and code recovery requires a fresh sign-in and ends family agreements.
- `createStopList` says who may close the whole app, one person of a list
  alone, and who may open it again, two different ones. It never asks the
  base. The app gives it a sign-in of a minute at most, by `authTime`,
  however long the session of the site lives. While the app is closed,
  `onlyKnown` lets in only the adults whose first visit is over, and
  `letIn` says who. No person is created and no device of a child is
  opened, whatever the call.
- Creating a child grants no play, score or star access. Version 5 of the
  accounts database clears legacy same-family agreements because those rows
  could have been created automatically. Explicit agreements across families
  remain in the database.
- The host can use `accounts.parental` for dated notice acceptance, confirmation
  and pairing transactions, revision checks, and independent score and star
  grants and withdrawals. Recovery clears grants along with sessions.
- No new dependency, and nothing changes for the other entries.

## 0.54.1

- Allow feedbacks hosts to opt in to ignoring unknown fields on rating writes.

## 0.54.0

- Add `/feedbacks` for app-scoped ratings and optional moderated text, with
  per-target aggregates, public approved text, and account export and erasure.
- Ship the feedbacks router, loader, composition entry and memory and PostgreSQL
  storage adapters. Require `@sentropic/contracts` 0.3.4 for the namespace.

## 0.53.0

- The default relaunch probe gives a live central about 25 seconds on an unsaturated host when pings time out.
- `h2a remote down` stops catalogue streaming while keeping the link open long enough to send its goodbye.
- Keep central health probes alive through ping timeouts and retries so a relaunch can detect an unresponsive owner.
- Remote can start again by itself after a login, a crash or an update. This is
  off by default. Turn it on once in a local terminal with
  `h2a remote autostart --confirm autostart`. The worker then runs under the
  `sentropic-mesh` user service. See “Starting Remote at login” in the README.
- Only shares still granted come back. A Claude session can return under another
  native terminal name when exactly one running session owns the same
  conversation. A share that cannot be verified stays private. Even an idle
  terminal channel closes as soon as verification refuses the share or
  Remote sees that you excluded its former ID.
- `cluster-mesh disable remote`, `h2a remote down` and `h2a remote kill` stop
  Remote and cancel automatic start. A temporary site stop does not.
  Disable also stops a manual worker at the saved address, even during
  startup. After `remote-stop-unconfirmed`, retry to repeat all withdrawals.
  Use `h2a remote down` for a manual worker when there is no saved address.
- With automatic start, a valid control waits up to 30 seconds after a link
  loss, as it does without it. No key is accepted until the share is confirmed
  again. A share that is refused or withdrawn ends control at once.
- Phone answers are enabled on the workstation and in the Claude live-text
  plugin. With a compatible site and host, the phone controlling a shared
  conversation can choose one option or allow or decline a supported tool
  once. The plugin checks the current request and its arguments. No keystrokes
  or permanent grants are involved. If delivery is unknown, check the terminal.
  To pause answers without stopping Remote, create `answers.off` in
  `${XDG_CONFIG_HOME:-$HOME/.config}/sentropic/live-text`.
- After an automatic start, the phone can read a shared conversation that came
  back, but it cannot answer. Share the session once more with its conversation
  in a local terminal, then take control on the phone.
- The public link (`./workstation/link`) reads the former terminal names of a
  moved share. An exclusion of a former name closes the share there too.
- What to do: update the user service, the h2a host, the live-text plugin and
  every reader of the share list together. To keep existing shares, turn on
  automatic start while the old worker is still connected. Agreements given
  with 0.52.0 do not cover phone answers, so share those sessions again.
- The h2a host must run `remote autostart` through `enableRemoteAutoStart` and
  `remote __auto-start` through `runRemoteAutoStartWorker`.
- The share list can now have version 4. Sharing a Claude session or stopping a
  share writes it, even when automatic start is off. **Version 0.52.0 and older
  cannot read it.** They share nothing until the file is removed.
- To go back, run `h2a remote down` with 0.53.0, remove
  `${XDG_CONFIG_HOME:-$HOME/.config}/sentropic/h2a/remote-control/share-allowlist.json`,
  install the older version everywhere, run a fresh interactive `h2a remote up`
  and share the sessions again.
- Separate clones of the same repository can each have a conductor. Verified
  callers read and claim their own clone's seat. Sessions in ordinary
  subfolders no longer hide that seat. Only a session at the main root
  can hold it. A conductor in an outer
  clone cannot delegate into a nested copy. Headless Vibe refuses delegation
  if it finds a `.git` entry in the target folder or a parent but cannot
  identify the clone. Revoke and reconcile now reject
  subfolders and linked worktrees. Use the main checkout root or omit the path
  when the seat is unambiguous.

## 0.52.0

- A second `up` in the same CLI process now returns `ok: false` with
  `runner-lock-held` and “Remote is already running.” It previously returned
  `ok: true` with `already-running` and the process ID. The service still
  returns success when its own `isAgentRunning` check detects a running agent.
- Remote masks recognized secrets on the workstation before sharing a
  conversation. The local consent prompt warns that values continued on the
  next line can still escape detection. Terminal output remains raw.
- A password option or quoted Authorization header can now leave the rest
  of a continued command readable. Masking also catches a line break inside
  a URL password, just before `@`, or in an incomplete `ghp_` token.
- Live and paged answer text must come from the conversation reader.
  Passing raw text to the generic event helper no longer authorizes sending it.
- The short status line shows the reason after `stopped`, for example
  `link=stopped:enrolment-hard-expired`. An ordinary `down` still shows `link=stopped`.
- After `/clear`, the pane hides the previous conversation's name even when Claude keeps it through the first question.
- After a clean site shutdown, failed connections before the greeting follow
  ordinary retry delays. A lost authentication or activation reply still
  protects the workstation from a duplicate link for 47 seconds.
- The session summary (`x-sx-summary`) carries what a screen needs to show a
  shared Claude session at a glance. Every new field is optional: an absent
  field means unknown, never zero.
  - `activity`: `working`, `waiting_human`, `waiting_background`, `idle`,
    `finished` or `unknown`.
  - `loop`: `armed`, `suspended` or `none`.
  - `lastProgressAt`: last reliable progress, to the minute.
  - `model`: the verified Claude model. `contextUsed`: percent of the context
    used.
  - `quota`: up to three windows (`five_hour`, `seven_day`, `spend_limit`), each
    with the percent used and the reset time.
  - `gateway`: `off`, `active`, `idle`, `rate-limited`, `unknown` or
    `unavailable`. `served`: the model served, when it differs and the gateway
    is idle.
  - `messages`: number of h2a messages waiting.
  - `jobs`: `open` and `attention` counts of delegated jobs.
  - `seat`: rank of the configuration directory on this workstation.
- A session that uses a gateway, an API key, an external token or an external
  provider sends no `quota` and no `seat`.
- A finished row that stays in the list keeps its name, last line, model and
  last progress time. Its other pane fields are cleared.
- After ten seconds without a complete session list, the workstation withholds
  finished session summaries as well as live ones until a fresh list arrives.
- Messages, gateway and jobs are sampled every 30 seconds, measured between
  starts, so a screen can lag a little more. A message file edited in place,
  with no file added or removed, can go unnoticed.
- `jobs` needs a host that provides `readTempAuditRegistryAsync` (see
  `registryWorker` in the local h2a entry point). Without it the field is omitted
  and one warning is logged. Pending and failed CLI jobs are counted for the
  parent their registry row declares: writers on the workstation are trusted for
  this.
- After Escape the pane follows Claude’s session status and keeps an armed loop.
  A session change clears the previous name and text while the new transcript loads.
- A terminal return carries `filled: true` on `term.gap` when it restores what a fresh open provides,
  the host screen and the last 1,000 lines the host still has (all if fewer).
  Neither operation can recover lines the host has lost. A truncated or inconsistent page keeps the warning.
- Taking a snapshot during a split reset marker preserves the reset.
- A missed transcript read preserves a blank summary. Cleanup keeps files of living processes after clock changes.
- If slow reads prevent verification for about five seconds, the workstation reports `transcript-unavailable` so you can reopen the conversation.
- Conversations open with partial history after a slow scan. If three reads time out, you can retry the same older page.
- Older conversation pages preserve message order, grouped tool results and image filtering across page breaks.
- A phone can answer a shared Claude session's pending permission request
  once. The plugin checks the request ID and choice. No keystrokes are sent.
  Answers remain disabled by default on the workstation and in the plugin.
- After ten seconds without a confirmed session list, the workstation closes
  the terminal with the retryable error `catalogue-stale`. Try again once
  the list is current. Withdrawing a share closes access immediately with
  `excluded`. Terminal and chat requests keep that reason across missed polls.
- The workstation reconnects automatically when the site finishes recovery
  or confirms its broker generation, even if an older site marked the refusal
  as final. Remote input stays blocked until the new link is active.

## 0.51.0

- Remote reads the conversation of a shared Claude session: live text (through
  the plugin in `assets/claude-live-text`), older messages after an agreement
  typed on the workstation terminal, stop and withdrawal. The conversation is
  sent as written: passwords and keys are not hidden.
- Notices of what Claude waits for are sent to the page.
- A terminal opens at the present: the screen of now with the last lines above,
  then live output. Without a screen from the host, the kept output is sent.
- The link recovers after a sleep or a network change, and admits the
  workstation without disk writes during synchronisation.
- A shared session stays in the list through missed reads. After ten seconds
  without confirmation it shows `unknown` and cannot be used; a withdrawal or an
  exit still applies at once.
- A terminal reader that falls behind gets the screen of now when the host can
  give it, and the kept output otherwise. Keys typed during the repair are
  refused.
- A single Ctrl-C still passes while a terminal is being repaired.
- Upgrade: an older program refuses the whole share list once a history
  agreement is recorded.

## 0.48.5

- Inbox notifications recover complete alias rows after leading NUL bytes, skip malformed rows and retry once on a concurrent append.

## 0.48.3

- The package now ships `dist/package.json`, written by the build:
  `{"type":"module","sideEffects":[…]}`, 243 bytes. Node reads the
  nearest `package.json` again for each imported file, to find its
  module format. That was the root one, 71 KB because of its exports
  map: a program that loads the whole h2a runtime read it about 1,200
  times (82 MB), and a central with 15,000 entries went over its
  350 MiB limit. The exports map, the entry points and the root
  `package.json` fields are unchanged.
- The file repeats the root `sideEffects` for `dist`, because bundlers
  read that field from the nearest `package.json`. The esbuild bundles
  compared are byte-identical to those made with 0.48.2.
- The memory registry entry reads its manifest relative to its own
  module, no longer through `import.meta.resolve` of the package name.
- An h2a image lists every `package.json` in its manifest and refuses
  one that is not there: rebuild the image, do not add the file to an
  existing one.

## 0.48.2

- `h2a_conductor_grant`, `h2a_conductor_revoke` and
  `h2a_conductor_claim` no longer fail with
  `mutation_lock_unavailable` when several run together on the
  central. They waited for the writer lock synchronously, on the event
  loop that also had to release the turns already queued by the same
  process: the wait could only time out, and it froze the central for
  up to 5 s, which made other processes time out behind it. The turn
  is now awaited without blocking the loop, for up to 10 s and never
  past the 8 s budget of a central call. The seat write starts only
  once the lock is held, so it runs once or not at all. Exclusion, lock
  order and the refusal returned when the wait expires are unchanged.
  The synchronous functions used by the CLI are unchanged.
- `h2a remote`: a handshake the broker refuses with a retryable `err`
  (`recovery-required`, `broker-fence-pending`,
  `broker-generation-unconfirmed`) is now written to
  `link-status.json` as `disconnected` with its code, at every
  attempt. Before, the file kept `stopped` / `up` and nothing showed
  the refusal. The `status` line names the reason of a disconnected
  link, and for `recovery-required` it says that the owner must
  confirm the recovery on the site page (new field
  `status.linkAdvice`, `null` otherwise).
- `h2a remote up` takes `.runner.lock` back when its owner is proven
  dead on this host; before, a killed worker blocked every later `up`
  with `runner-lock-held`. A lock of another host, of a live process,
  or with any doubt is still refused. The lock record gains a
  `provenance` field (machine, boot, pid namespace, process start),
  which exposes a reused pid; `readRunnerLockOwner` and `status` do
  not return it. For a record written by an earlier version, only an
  absent pid is a proof. `down` no longer signals a pid that was
  reused.
- `h2a remote up` returns once the detached worker has reported. It
  kept the worker's stderr pipe open and waited as long as the worker
  lived. The worker now also survives a write to that closed pipe.
- `h2a remote up` no longer lets a started agent pass for an open
  link: its result carries `linkEstablished`, and a `notice` saying
  that the link is not established yet. While the worker dials,
  `link-status.json` says `connecting` instead of `stopped`; it is
  written before the start, so it no longer covers what the worker
  reports, and a start that fails is recorded as `stopped` with its
  reason.
- `runRemoteControlVerb('up')` answers `agentRunning: true` only when
  the start gives the pid of the agent. While the detached worker has
  not answered, it says `false`, and the `notice` speaks of the link
  only; before, a start the worker then refused had already been
  announced as a running agent. The caller adds the worker's verdict,
  as the `h2a remote up` command does.
- `h2a remote down` no longer kills a slow worker inside its last
  status write. After the unchanged 2 s bound it lets the worker finish
  for up to 3 s more; `kill` and an unacknowledged revoke do not wait.
  The signal is then sent while the command holds the state locks (1 s
  at most for each), so the worker cannot be in a write. A worker
  frozen inside one is still ended. Once the process is gone, the
  command removes what it left: the state locks, `.runner.lock` and
  the runner record. No `.lock.quarantine-*` file is created.
- `handleConductorReleaseAsync` awaits the same turn for a release that carries a transfer; without one, `h2a_conductor_release` is still refused at once.

## 0.48.1

- Port the h2a post-rc.17 fixes (rhanka/h2a `v0.98.13-rc.17`..`b47841692`)
  into `./workstation/local/h2a`, under the same import rewrites and
  `PORT-EDGE` seams as the rc.17 port. An operator grant now survives a
  reconnect of the same instance — new sessionId, same central
  attachment, same live process launch — proven by an instance-key
  session seal (new internal module `runtime/identity/session-seal`;
  `H2ASession` gains the optional `attachmentSeal`, withheld as
  process-identity at the mirror send boundary) against launch
  evidence the grantor signs into the grant audit at grant time; the
  session registry seals only its own instance's rows (`sealSigner`).
  A launched session's two presences (the wrapper reader and the
  agent's MCP server) now delegate as one: `launchedSession` /
  `launchedTerminal` bind them by process parentage only, vibe
  delegation accepts the seat or CONTROL held by either identity,
  and stdio derives the delegation from the launch reader when the
  host hides the launch environment from its MCP server. No deep
  export is added (the new module is internal to the ported tree)
  and no dependency changes.
- Fix the lazy shim bridge ignoring a late Track registration while
  its first central connection is still pending (P14-1): an empty
  name list counts as unknown, and each request makes one local
  attempt before it goes to central. Once the bridge has tried to
  connect, Track reads go to central, as in h2a.
- `h2a_session_open` no longer accepts a caller-declared `pid`, and
  ignores a declared `pid` or `startTime` (rhanka/h2a #1264). The row
  keeps the process observed by the bridge, so a session can no
  longer borrow the seat of another launch.
- The shipped registry-entry digest tables are now host-injected
  (D3): new seam `registerShippedEntryDigests` (the 21st in
  `INJECTION_MANIFEST`) supplies the current and prior tables that
  `registry/bridge-lock` verifies against, replacing the copy
  previously compiled into this package, which named an h2a version
  and digest no published h2a carried. The bridge-lock checks are
  unchanged, and without the registration every read of either
  table throws, so verification refuses instead of accepting an
  unproven descriptor. `registry/shipped-entry-digests` is removed;
  `CURRENT_SHIPPED_ENTRY_DIGESTS` and `PRIOR_SHIPPED_ENTRY_DIGESTS`
  remain available from `registry/bridge-lock` as live views over
  the registered tables.
- The bridge version is read from the registered h2a host package; no
  h2a version is compiled into this package. `embeddedPackageVersion`
  is no longer exported from `runtime/mcp-central-descriptor` (0.48.0
  exported it). When the host version cannot be read, for example
  while `npm i -g` replaces h2a, the bridge announces `unknown` in
  `serverInfo.version` and in its registration instead of failing the
  handshake; `unknown` is never reported as matching the installed
  version.
- Known limitation, already present in 0.48.0: in a managed image, the
  image policy refuses the `--import` preload of the h2a workers.
  Asynchronous Focus builds fail with `worker_spawn_failed`, and the
  automatic upgrade at boot does not start (no message is shown). npm
  installations are not affected.

## 0.48.0

(Main carried the `./trunk` changes below as its 0.45.0 candidate, the
modal-detector help-text fix as its 0.45.1 candidate and the
workstation-memory service as its 0.47.0 candidate (#1320), without this
port; this branch carried the port as its 0.46.0 candidate. npm still
lists 0.44.0 as latest, so all change sets first ship together in
0.48.0.)

- New public subpath `./workstation/local/h2a`: the verbatim h2a
  local-workstation port with a typed host-injection API
  (`INJECTION_MANIFEST`, 20 `registerX` seams, `assertInjected()`). Every
  host edge (Track, Focus, `@sentropic/h2a-runtime` loaders, webjobs) and
  host asset/entrypoint paths (`registerHostPaths`) are registered by the
  embedding host at startup; no production path in the ported tree
  loads `@sentropic/h2a-runtime` or `@sentropic/track` by name
  (caller-supplied test seams excluded) (focus publish,
  canevas and loop adapters, remote-agent catalogue/terminal,
  human-output, the pty actuator, the Track package probe and the Focus
  runtime-dependency list all go through `inject-ports.ts` seams,
  enforced by a guard test), and neither package is a dependency of this
  package. This package gains
  the h2a runtime npm dependencies (`@hono/mcp`, `@hono/node-server`,
  `ajv`, `toml-eslint-parser`, `hono ^4.13.16`) the ported tree imports.
  Third-party licence notices for the inlined BPMN bundle and the
  vendored h2a/engram sources ship in `THIRD-PARTY-NOTICES.md`. The port tracks h2a `0.98.13-rc.17` (`0f224e6c4`): the
  rc.17 `runtime`/`registry` delta is applied verbatim under the same
  import rewrites and `PORT-EDGE` seams, including the new
  `runtime/governance/seat-conductor` modules (P10). Beside the index
  entry, the 248 deep paths imported by h2a's thin consumer
  (rhanka/h2a#1255) are exported explicitly as
  `./workstation/local/h2a/<stem>` (dist `types` + `import`), generated by
  `scripts/h2a-deep-exports.mjs`; there is still no wildcard export,
  because the published-install qualification gate only admits enumerable
  exports, each import-probed in a clean consumer (P8c, P10).
- Restore two user-facing help texts in the workstation terminal modal
  detectors that were lost versus the old h2a hints (h2a request « 0 nouveau
  code spécifique h2a. Tout est cluster mesh »; source of truth:
  h2a REVIEW-1229-r4-helium §2 and `onboarding-core.ts:375`/`:431-432` on h2a
  origin/main). `cli-hooks-review-required` again documents the Codex option
  '3. Continue without trusting (hooks won't run)' with the
  '(persistence not verified)' caveat, and the Vibe `cli-update-modal-blocking`
  hint again gives the runnable command `vibe update`, the env var
  `VIBE_ENABLE_UPDATE_CHECKS=false`, and `enable_update_checks = false` in
  ~/.vibe/config.toml. Detector codes and reasons are unchanged (no contract
  change). Carried on main as the unpublished 0.45.1 candidate; first ships
  here in 0.48.0.
- Add the structured session profile, watch and conformance vectors to `./trunk` (resynced from the `0.32.0` Remote chat candidate onto `0.44.0`, reserving `0.43.0` for the modal-hints fix).
- Accept only one-use `allow` or `deny` in `sx.permission`. Both framing and schema validation refuse `allow-once` and `allow-always`.

## 0.47.0

- New command `cluster-mesh` and its local service, `sentropic-mesh`: one systemd user unit (`assets/local`),
  one process per module, private Unix sockets and no network listener. The `messaging` module, which runs the
  installed h2a central, is delivered off.
- Workstation memory, the first module: the CLIs of an enrolled folder record the owner's requests, the owner's
  answers in dialogs and their own final answers, and receive a recall block when a session starts, whichever CLI
  wrote the content. `cluster-mesh memory` gives `enrol`, `status`, `doctor`, `recall`, `attach`, `detach`,
  `revoke`, `disable` and `hook`. Nothing is recorded before the owner enrols a folder in a terminal. See
  `docs/memory-workstation.md`.
- The SQLite storage keeps one row per record, so the cost of a write no longer grows with the journal. A file of
  an earlier version is converted by its first write, and an earlier version then refuses it (`open-refused`).
- The SQLite writer reads `/proc/locks` again before it declares its lock lost.
- A session turn and its event are written in one transaction.
- Skips `0.46.0`, claimed by #1311.

## 0.44.0

- The `@sentropic/engram` memory peer moves from `>=0.33.0 <0.34.0` to
  `>=0.36.0 <0.37.0` (dev pin `0.33.0` -> `0.36.0`). The engram owner verified
  the 0.36.0 `.d.ts` surface: `./memory-substrate` byte-identical,
  `./mcp-memory` same exports plus an optional `sessionHistory` field,
  `./session-front-contracts` same exports plus two additive types, export
  paths unchanged, no `requiredMember` removed or renamed. The catalog
  `requiredMembers` checks for `mcp/memory`, `engram-memory/substrate` and
  `engram-memory/session-front` are proven against the installed 0.36.0 by the
  existing contract tests. The duplicated peer pins in the root `Makefile`
  (`CLUSTER_MESH_PEER_TOOLS`, install-lane `PEERS`), `.github/workflows/ci.yml`
  qualification `PEERS` lists and `tests/storage/cold-workspace.sh` follow to
  0.36.0 under scope exception `BR-ENGRAM-EX1`; the separate
  `engram-substrate-receipt@npm:@sentropic/engram@0.21.3` alias is unchanged.
  Skips `0.42.0` (taken by #1303) and `0.43.0` (reserved for the modal-hints fix).

## 0.42.0

- Lane pilot `createFileCapacityAdmission` (resynced on top of `0.41.0`,
  keeping `0.43.0` reserved for the modal-hints fix): use POSIX/BusyBox-compatible
  `flock -x -n 3` with a bounded 30s retry loop (injectable clock/sleep/spawn
  for testing) instead of GNU-only `--exclusive --timeout 30` so capacity
  locking keeps its 30s blocking-wait semantics on both util-linux and BusyBox
  (Wolfi `base/node-dev:26`).

## 0.41.0

- `/pages` composition: the new `./compose/pages` export ships
  `createPagesNamespaceModule`, which prepares the first-party in-process
  `/pages` namespace without resolving any external provider. Preparation is
  side-effect free: a disabled option returns the unmounted
  `disabledNamespaceModule('/pages')` and never touches the host factory, and
  an enabled one invokes it only when `createClusterMeshPlugin` builds
  routers, so the dedicated Pages deployment mounts the result at `/` and keeps
  its public URLs.
- `compose/disabled` admits `/pages` beside `/llm-mesh`, `/gw`, `/memory`
  and `/apps`, and keeps the existing unmounted 404 behavior for an
  intentionally disabled preparation.
- The `@sentropic/contracts` floor moves to `^0.3.3`, the release that appends
  `/pages` to `CLUSTER_MESH_NAMESPACES` after `/code-git`.

## 0.37.0

- Remote V6 cluster-mesh takeover (PR-S-CM2; skips `0.33.1`-`0.36.0`, reserved by
  open PRs):
  - Replaced PR-S-CM1's thin rewrites in `./workstation/enrolment-client`
    (`token-store.ts`, `pkce.ts`, old `refresh-lock.ts`, old `node-key.ts`) with
    verbatim moves of the h2a auth stack (`auth-token`, `oauth-pkce` with
    loopback receiver/refresh grant/ID-token validation, `refresh-lock`,
    `enroll-flow`, `publish-errors`, `publish-config`, `remote-profile`,
    `bind-decision`, `workspace-binding`, `keyring`, `node-key`) keyed per
    issuer/federation/resource, plus per-cluster enrolment record storage.
  - Added `./workstation/link` (node-role adapter over `createTrunkLinkOwner`
    plus moved `catalogue-watch`, `catalogue`, `catalogue-plan`, `exclusions`,
    `share-allowlist`, and `authority-ids`).
  - Added `./workstation/run-proof` (10-field tuple verifier, HMAC `runId`,
    Linux `/proc` and macOS `sysctl`/`ps` OS evidence readers, Claude V11 /
    Muse V12 / generic CLI qualification manifests and drift verifiers).
  - Extended `./workstation/consent` with D5-hardened physical-human consent
    prompt engine (flush type-ahead, Enter/default deny, exact displayed-code
    approval), V14 `/h2a:rc` physical-human line recognizer, V15 ANSI banner &
    token-free session URL builder (no QR), and Sentropic workspace-link
    resolver. Added `./workstation/consent/tty` for the POSIX `/dev/tty` opener.
  - Added `./workstation/runner` (V8a record-driven and V8b consent-scoped
    runner controller).
  - Added committed remote-scope proof tooling (`scripts/remote-scope-count.mjs`,
    `scripts/remote-scope-manifest.json`, `scripts/remote-scope-exceptions.json`,
    `scripts/remote-scope-count.test.mjs`) with `isProductionPath` parity test.

## 0.36.0

- Headless workstation lane pilot (PR-1, `./workstation/lane-pilot`, bin
  `cluster-mesh-lane`; skips `0.33.1`, `0.34.0`, and `0.35.0`, reserved by
  `#1292`, `#1293`, and `#1282`):
  - Native `agy` (Gemini Helium) and `vibe` (Mistral 5 Flash) headless lane
    supervision with policy defaults, model allowlist, and owner-only `0600`
    `workstation.json` loader.
  - B1/M2 socket and device isolation: `--tmpfs /run` with read-only
    `/run/systemd/resolve`, `--dev /dev`, strict env allowlist, and
    policy-approved Docker socket opt-in recorded in receipts.
  - B2/B4 git isolation: lane-private shared gitdir with read-only common dir,
    out-of-cage audit via `GIT_ALTERNATE_OBJECT_DIRECTORIES` (never running git
    through `<wt>/.git` or lane config), author/trailer checks, and Python
    extension plus shebang rejection.
  - B3/N1 home confinement: `--tmpfs $HOME` with read-only allowlist binds,
    per-lane copy-in CLI state, and ephemeral caches discarded on exit.
  - B5/M4/N3 lifecycle: child slice `h2a-agents-lanes.slice` (conductors in
    `h2a-agents.slice` stay allowed), `SO_PEERCRED` caller verification port,
    `reserveBeforeSpawn` at scope entry, transient user supervisor service,
    orphan reaper, and worktree lock outside the lane-writable worktree.
  - M3 pipe-only auth/ToS/denial parsing tripping `quota-block` and single
    deduped notice; N2 Node `>=24.15.0` guard and `scripts/install-lane-pilot.sh`.
  - Known residual (M1, deferred to PR-3 per owner 20/12): shared host TCP
    loopback namespace (no `--unshare-net` relay in PR-1).

## 0.35.1

- Accept `@sentropic/comments` 0.5.x as an optional peer (`^0.3.0 || ^0.4.0 || ^0.5.0`,
  catalog `COMMENTS_RANGE` widened to match): the 0.5.0 release adds the
  browser-safe `./decision-answer` subpath without touching the M1 storage
  members the comments namespace binds (`createAnnotationRevision`,
  `validateCapacityDescriptor`, `hashRecord`). Patch release required by the
  enforce-package-bump gate (src/modules/catalog.ts changed); rebased on top of
  0.35.0 (PR #1282). Originally 0.31.6, then 0.33.1 after PR #1296, now 0.35.1
  after PR #1282. PR #1293 (rf-s36) carries its own 0.34.0 minor bump and
  rebases on main if it merges second.

## 0.35.0

- Add storage-neutral `LiveSlocStorePort` and SQLite `LiveSqliteSlocStore` companion tables (`cm_live_sloc_*`) for Git Live SLOC projections without changing `LIVE_GENERATION_DESCRIPTOR_DIGEST` (skips `0.33.1` reserved by `#1292` and `0.34.0` reserved by `#1293`).

## 0.33.0

- Remote V6 workstation core (PR-S-CM1; skips `0.32.0`, now carried by `#1293` as `0.34.0`):
  - SG-8 trunk wire reconciliation: `catRow` and `TrunkCatalogueSourceRow` accept
    optional `lastHeartbeat`, `operable`, `excluded`, `generation`, `incarnation`,
    `shareRevision`, and Sentropic `workspaceId` (rejecting local `ws:` prefixes)
    while keeping strict `trunk_schema_unknown_field` rejection.
  - Added `./workstation/consent` (`resolveRemoteControlEnabled` default-on flag
    resolver and canonical `h2a cluster enroll` CLI option schema).
  - Added `./workstation/catalogue-privacy` (V9 private-by-default catalogue
    filter, share allowlist/revocation/exclusions/serving-state policy, local
    path and `ws:` stripping).
  - Added `./workstation/profile` (HTTPS-only pinned SHA-256 / Ed25519 profile
    verifier, no-redirect 16 KiB fetcher, revision immutability, atomic `0600`
    store).
  - Added `./workstation/enrolment-client` (S256 PKCE helpers, `0600` token
    store, refresh lock, Ed25519 node-key/record store, ceremony open/poll over
    `./node-enrolment/wire`, and unsigned `EnrolmentStatusOutcome` gate).
  - Added `./workstation/terminal` (moved pure `terminal-modes`, `reset-relay`,
    `session-links`, `screen-shadow`, `terminal-reply-filter`, extracted pure
    `modal-detectors`, `cli-question`, and `control-reclaim` with injected
    `HeadlessCtor` and zero `@xterm/headless` or OS built-in dependencies).
  - Added `./workstation/process-pilot` FOUNDATION Point 3 port declarations.
  - Added transitive subpath import-graph boundary tests (`browser-safe` vs
    `node-only`; bans `hono`, `pg`, `node:sqlite`, `@playwright/*`, `happy-dom`,
    `xterm`, `@xterm/*`).
  - Note on Node engines: root `engines.node` remains
    `>=24.15.0 <25.0.0 || >=25.9.0` for the `node:sqlite` `3.51.3` floor;
    `./workstation/*`, `./trunk`, and `./node-enrolment/wire` use only Node 22+
    built-ins and are verified on Node 22.

## 0.31.5

- Engram peer pinned to 0.33.0 (`>=0.33.0 <0.34.0`, development pin
  `0.33.0`): the catalog range, the cold-workspace peer tools, the
  post-publication qualification tuple and the recorded install universes
  follow the published 0.33.0. No runtime API change in cluster-mesh.

## 0.31.4

- Encode and verify canonical graph bytes with portable SHA-256 and a 256 KiB limit.

## 0.31.3

- Export the linked graph v1 directory checks and block types from `./graph/contract`.

## 0.31.2

- Namespace upgrade bridge (`./hono/upgrade-bridge`, `./hono/mounts`): one
  Node `'upgrade'` listener resolves the request path through the same mount
  map the HTTP routers use, so a namespace that answers `/apps/auth` also
  answers upgrades under `/apps` and a host that overrides the mount moves
  both seams together. Unknown paths, disabled namespaces and a draining
  instance (`accept` returning `false`) are refused before any dial, and the
  namespace's own upgrade surface is handed the Node upgrade triple. Namespace
  modules may declare `createUpgrade`, and the runtime generation is forwarded
  to both factories, so a namespace serves the generation that owns it.
- Upgrade drain reaches admissions already in flight: the bridge takes an
  optional `signal` that aborts when the owning generation drains, and hands the
  namespace that `signal` and an `accepting()` check with the Node triple, so an
  asynchronous admission is cancelled instead of completing on a draining
  instance. The bridge also owns the socket errors Node stops handling once
  `'upgrade'` fires: a client reset during admission no longer raises an
  uncaught exception.
- The HTTP plugin hands the runtime generation to a namespace only when the host
  exposes one: a host that predates it keeps mounting its namespaces.
- Remote-control composition (`./compose/remote`): prepare the `/apps`
  remote-control feature as a first-party in-process module on the mutualized
  instance. A disabled feature mounts neither routes nor upgrades and never
  invokes the host factory; an enabled one is built from the same route surface
  as its dedicated deployment, `/apps` mounted at `/`, so the public URLs are
  preserved. `disabledNamespaceModule` also accepts `/apps`.
- The `@sentropic/contracts` floor moves to `^0.3.2`, the release that declares
  the namespace upgrade seam (`ClusterMeshNamespaceUpgrade`, `createUpgrade`).

## 0.31.1

- SQLite refusals name the Node.js releases that meet the default minimum and
  report the requested SQLite version when a caller sets a stricter minimum.

- GL4 SQLite hardening, content protection and Q0 indicative harness (plan/09 rows 21, 24, 23):
  - L4b-S (Row 21): Enforce content protection on real SQLite (`protected-payload.ts`,
    `private-lifecycle.ts`, `sqlite.ts`): pre-persistence secret/path exclusion before sealing,
    blind-indexed encrypted derived search, visible capture instability, sanitized diagnostics,
    `PRAGMA temp_store = MEMORY` + `PRAGMA secure_delete = ON`, `VACUUM INTO` backups with keys
    strictly outside SQLite, and double-layer cryptographic erasure on purge preserving committed
    history. Replaced GL2's in-DB `cm_gen_private_keys` table with the external
    `SqlitePrivateKeyProvider` seam (Row 22 L4b-H dependency in `rhanka/h2a`; no
    content-decryption key is stored in SQLite or its backups — the leased-pin HMAC
    secret in `cm_gen_incarnations.token_secret` (Row 16) remains in SQLite, so backups
    of that table stay sensitive; moving it behind the provider seam is a Row 16 follow-up).
  - L3b-S (Row 24): Add D-9 A SQLite engine predicate (`evaluateSqliteEnginePredicate`,
    `SQLITE_QUALIFIED_BACKPORT_VERSIONS`, `ADVERTISED_SQLITE_NODE_LINES`,
    `probeCurrentNodeSqliteLine`), procfs inter-process writer exclusivity probe
    (`inspectSqliteWriterExclusivity`), atomic single-transaction SQLite bootstrap, and
    qualification record (`docs/operations/live-storage-sqlite.md`).
  - Q0 (Row 23): Build backend-neutral indicative measurement harness (`storage/qualification.ts`),
    L0-aligned deterministic fixture (`qualification-fixture.ts`), routine-tier SQLite tests
    (`qualification-q0.spec.ts`), and protocol record (`spec/QUALIFICATION_MODULE_STORAGE_Q0.md`)
    with process inventory, literal RSS baseline, and explicit `verdict: none` (class D full
    100,001 + 1,501 run reserved for conductor).
  - GL4-FIX1 review corrections (DeepSeek GL4 review): the private-key provider is now
    fail-closed (no fabricated ephemeral default; minting over sealed rows refused);
    shipped asset `001` is restored byte-identically and forward asset `003` drops the
    legacy `cm_gen_private_keys` table on upgraded databases (backups refuse while that
    table is present); the GL3 private derived-index shape is rebuilt forward with
    plaintext terms purged; sealed private values are AAD-bound to their row;
    diagnostics accept closed codes only; `temp_store`/`secure_delete` apply at engine
    open before bootstrap and migrations; Q0 case budgets scale by tier (routine 60 s
    unchanged, opt-in qualification tier 1 h).

- GL3 engram live adapter (`./engram-live`, plan/09 rows 18–20: L3a-L1, P1-S, L3a-L2):
  - L3a-L1: Add live generation descriptor (`descriptor.ts`), canonical binary-safe batch codecs
    and 4 MiB guard (`codecs.ts`), S-L6a hardened declaration registry with exact identity
    triangle, predecessor-revision predicates and atomic unregister (`declarations.ts`),
    fenced live storage adapter covering all 7 write classes, m12 terminal progress compaction
    and Rule 2.5 bounded rebase preserving leased pins (`adapter.ts`), and SQLite live
    composition binding (`sqlite.ts`, `index.ts`).
  - P1-S: Add typed PR mapping receipts (`deliverPrSyncBatch`, `getPrMetadataCursor`,
    `listPrObjectJobs`) strictly separating metadata cursors from private object-acquisition
    jobs, rejecting mismatched acquired OIDs and fabricated complete attribution on null bases.
  - L3a-L2: Add bounded pinned readers over `leased-snapshots-v2` (200 facts / 1 MiB,
    multi-repository vector continuation, Q2-A authenticated reopening, deterministic
    stale-boundary restart; `readers.ts`), AES-256-GCM host-key protected payloads with zero
    plaintext fallback (`protected-payload.ts`), latest-only private lifecycle and unregister
    physical purge preserving committed history (`private-lifecycle.ts`), and committed-only
    remote transfer with Q6-A email handling and rebind invalidation without redirection
    (`transfer.ts`).

- GL2 durable SQLite (`./storage/sqlite`, plan/09 rows 15–17: S1b, S2g, S3):
  - S1b: Add durable SQLite journal lanes (`journal.ts`) and writer fences (`fences.ts`) with
    restart-durable watermarks, contiguous replay, fenced checkpoints, poison/retry/resync,
    post-lock-wait and commit-time fence verification, and durable profile advertisement.
  - S2g: Add durable SQLite indexed generation backend (`generations.ts`, `001-generations.sql`),
    leased pins v1/v2 with authenticated boundary reopening (`pins.ts`), and coordinated
    single-writer aged/weighted hot-vs-historical scheduler (`scheduler.ts`).
  - S3: Add durable SQLite visibility barriers and coverage hierarchy (`barriers.ts`), physical
    disposal (`purge.ts`, `PRAGMA secure_delete = ON`, WAL truncate, `VACUUM`, temp-file
    scrubbing), L6b m12 terminal progress compaction retaining idempotence receipts, and
    manifest-driven SQLite schema migrations (`migrations.ts`, `002-lifecycle.sql`,
    `manifest.json`) with bootstrap, upgrade, drift detection, and interrupted-migration
    reconciliation.

- K5b-1 & K5b-2 (`./storage`, rows 14b-1 and 14b-2, L3a v4.2 AMEND-L3A-1..5):
  - Add generation-family catalogue (`GENERATION_FAMILY_CATALOGUE`, `matchesGenerationClaim`),
    `StorageDeniedReason` runtime vocabulary (`STORAGE_DENIED_REASONS`, `isStorageDeniedReason`),
    generation descriptor validation & digest (`validateGenerationDescriptorConfig`,
    `generationDescriptorDigest`), Q1-A mutable visibility tombstones, and Q2-A
    `leased-snapshots-v2` authenticated boundary reopening contracts.
  - Wire indexed generation runtime (`generations-indexed.ts`), `createKernel` composition
    validation (`GenerationCompositionOptions`), exact-claim negotiation (`generationsExact`,
    `leasedSnapshotsV1`, `leasedSnapshotsV2`, `CONSUMER_CLAIM_REQUIREMENTS`,
    `satisfiesClaimRequirements`), and reference indexed backend with the full shared and
    discriminating K5b corpus (`generation-pin-survives-rebase`, E0-1..E0-8, B8, B9, B10,
    B11, B13, R6-N02..N11, M8, CTD-1). Legacy `src/storage/generations.ts` is preserved
    byte-identical.

## 0.31.0

- h2a memory host adapter: the host binding registry is process-global, in a
  versioned `Symbol.for('sentropic.h2a-memory-host.host-bindings/v1')` slot, so
  two installed copies of the package see each other's registration. The
  registry fields are frozen. Inherited fields and non-callable openers cause
  `memory_host_binding_invalid` and leave the registration unchanged.
- h2a memory host adapter: a call whose `_meta` is not a record is refused with
  `memory_session_carrier_invalid` by `resolveSession`, `callTool` and `ingest`,
  instead of throwing an uncoded `TypeError`.
- `engines.node` is `>=24.15.0 <25.0.0 || >=25.9.0`: the Node releases whose
  bundled SQLite reaches the `3.51.3` floor the ownership engine refuses below
  (first available in Node 24.15.0 and Node 25.9.0). The open refusal now names
  those releases. Upgrade older runtimes before adopting 0.31.0. Consumers
  pinned to `^0.30.x` retain their previous Node compatibility range.

## 0.30.26

- Access port: `verifyAuthority` also requires the verified mandate's `scope` to
  be the port's workspace. A validly signed mandate of another workspace no
  longer authorizes a citation ingest or a Point 6A write here.
- Citation ingest: `/v1/session-front/ingest` with a citation body records
  nothing for a workspace that has not opted in and answers
  `403 memory_workspace_not_enrolled`, the refusal the journal and the host
  adapter already give. `MemoryAccessPortOptions` therefore requires
  `isEnrolled`, and the port refuses to construct without it.
- `H2A_MEMORY_REGISTRY_ENTRY` publisher version follows the package.

## 0.30.25

- h2a memory host adapter (MEM-C1, package root): `createH2AMemoryHostAdapterV1`
  returns `{ contract, entry, builtin, resolveSession, callTool, ingest }` for a
  host bound with `registerH2AMemoryHostBindingV1`, and
  `composeH2AMemoryRegistrationV1` the `{ entry, builtin, service }` a central
  registers, with `service(principalRef)` fixed to one verified principal. Every
  operation resolves membership, the closed session carrier, the durable
  enrollment and the signed mandate again. No endpoint is added.
- `H2A_MEMORY_REGISTRY_ENTRY`: the registry descriptor of the memory provider,
  with `contracts/memory-mcp.manifest.json` as its pinned asset.
- `MemoryService`: `scope`, `authorize`, `ingest` and `callTool`. A citation body
  given to `ingest` needs a mandate of this workspace and cites the caller's own
  session.
- Governed runtime: `invalidateProjections` lets the host's `coverage.verify` run
  the engine's invalidation cascade, so a forget can report `complete`.
- Governed store: a withdrawn candidate can no longer be admitted. Engram 0.29.2
  kept it pending in memory until the next open, and an admission in between made
  it a record again; the neutral handle now refuses that commit.
- The `journalCursor` of a journaled commit is its decimal position in the causal
  journal instead of an opaque `cursor-…` string.

## 0.30.24

- Memory service (MEM-C1, `./compose/memory`): `createMemoryService` composes the
  complete `/memory` service of one workspace on a durable session-db
  (`openPostgresSessionDb`, `openSqliteSessionDb`): the access port with its
  production store and sealed session turns, the published Engram session front,
  the caller directory, the workspace opt-in and, when the host supplies its
  governed definition on the same PostgreSQL schema, the memory tools.
- Session journal: `/v1/session-front/ingest` also takes a published
  `engram.session-event/v1` envelope and delivers it once through
  `createEngramSessionJournalPort`. The session entry and the cited turn commit
  first; a workspace that has not opted in answers `403 memory_journal_disabled`,
  a storage fault the existing degraded response. The citation body, the
  namespace paths and the receiver route table are unchanged.
- Workspace enrollment: a durable, audited and idempotent opt-in that requires
  `memory:lifecycle` on that workspace; no decision means not enrolled.
- Session-db session entries (row 27b, B1-min): `createSessionDbEntries` with
  `noteSessionEntry`, `getSessionEntry` and `listSessionEntries`, one fenced
  kernel transaction per note, first caller wins, identical notes replay.
- Module catalogue: `engram-memory/session-front`
  (`@sentropic/engram/session-front-contracts`).
- Access port: a transient session-db fault is the retriable degraded response
  instead of a permanent session-db refusal.
- Governed store: a store holding a withdrawn candidate opens again. Engram 0.29.2
  leaves the stored control pending after a withdrawal and then refused the whole
  store with `JOURNAL_CORRUPT`; the neutral handle now reads that control as
  withdrawn when, and only when, its fold state says so.

## 0.30.18

- S5a workspace-store probe (`./workspace-store`, lot E0p): add `runS5aProbeV1`
  to measure export UID, free/quota bytes, stale lookup, and two-node read
  visibility latency over injected ports (`S5aProbePortsV1`), returning typed
  outcomes (`S5aProbeOutcomeV1`) without partial passes on port failure.

## 0.30.17

- Remote agent execution catalogue entry (E1a): register the `execution`
  module id in `CLUSTER_MESH_PROVIDER_MODULE_IDS` (`modules/contracts`) and
  `PROVIDER_CATALOG` (`modules/catalog`, `subpath: './execution'`,
  `EXECUTION_MODULE_RANGE = '>=0.30.17'`), so the module registry recognizes
  `execution` and refuses unknown or malformed execution modules with
  `ClusterMeshModuleUnavailableError`.
- Lazy execution module loader (E1b): export `loadExecution` via `./loaders/execution` (`loaders/execution/index`), refusing missing or unregistered leaves with `ClusterMeshModuleUnavailableError`.

## 0.30.16

- Session-turn transport: the route now answers a `stream` request with JSON
  before it commits a `200 text/event-stream`. A host that raises no ownership
  decision cannot open a stream and answers the new
  `503 session_turn_stream_unavailable`, while a host verdict is returned with
  its own `403`/`404` status, so an unknown turn or a foreign generation is
  refused deterministically instead of through an abruptly terminated body.
  Each request path is mapped to the one operation it performs, so a rewritten
  path cannot borrow another operation's semantics, and a port set that serves
  no operation keeps the frozen `503 session_turn_unavailable`. The pilot
  `lease` and `sessions` handlers are mounted beside the frozen turn paths and
  answer that same unavailable refusal on a composition root that does not wire
  them. `sessionTurnPaths` and the conformance fixture are untouched.

## 0.30.15

- Former memory port retired (6A-S3, row 25): `./memory` keeps only the
  capability-gated replication surface. The structural port, its evidence
  carrier, the shadow-adapter factory and their availability and result types
  leave the public surface.

## 0.30.14

- `/memory` namespace and degraded mode (6A-S1c, row 21): `./memory` ships the
  R12 access port — the D17 health status with its banner, the session-db
  citation seam on session-front ingest, and the Point 6A write gate over
  domain-blind record batches — on a storage contract whose single atomic
  commit carries the records, the neutral `scope-outbox-v1` units, the
  aggregate updates and the guard expectations together, so an unreachable
  remote yields the degraded state and its scoped outbox drains in causal order
  on recovery under one durable drain lease. `./compose/memory` mounts the
  namespace only over the storage kernel's own atomic neutral-outbox
  capability, re-checked by identity against the artifact its access port was
  constructed with, and every write additionally requires the H2A mandate
  carrier the row 20 verifier accepts; a host that can present neither mounts
  nothing rather than a namespace it cannot back.

## 0.30.13

- Trunk protocol v1 (RM-C lot F, `./trunk`): the §7.7 wire surface shared by
  DB-01 and the app — JCS framing bounded by `TRUNK_RECORD_MAX_BYTES` (32768),
  the closed §7.2 record schemas, catalogue projection, credit ledger, clause
  17 handshake sign/verify, clause 24 fingerprints and clause 25 refresh PoP
  signing parity — carried by the §7.7 suites 1-7 vectors and the operational
  inventory. Every owner (catalogue, terminal, credit, instance, propagation,
  watch) is held to a per-member contract: the §8 handout checker confines each
  declared member's callable operations, credentials and terminal handles,
  rejects a callable carried in ordinary data, refuses every non-owner path and
  never hands out the live credit ledger, so the link-owner handouts stay
  bounded to the declared surface.

## 0.30.12

- Session-archive Lot 1 (`./session-archive`): register the four existing
  archive files in a local SQLite ledger from a closed `legacy-adoption-v1`
  adoption manifest, through `register-legacy`, `status` and `plan` on the
  `session-archive` bin. Registration hashes the files it finds locally and
  compares them with the manifest: no network call, no decoder, no extraction
  and no deletion of any original, and a mismatch or missing evidence keeps an
  archive adoption-pending under a hold instead of verified. The module owns
  its ledger header — `application_id` is a fixed format magic checked on
  every open and `user_version` stays at the last confirmation nonce — and the
  whole registration runs under one create-exclusive `ledger.sqlite3.lock`
  that fails busy with its path, pid and creation time rather than reclaiming
  itself; offline recovery is an operator action documented in the README.

## 0.30.11

- Replay guard (R24, RG1-RG4): `@sentropic/cluster-mesh/replay-guard`
  adds the shared PostgreSQL-backed single-use proof consumption
  capability (`cm_replay_ledger`): policy registration at assembly,
  atomic consumption across replicas and restarts, transactional
  consumption with protected mutations, database-time freshness with
  signed-deadline expiry, bounded purge, saturation refusal and
  decision metrics, failing closed with no process-local fallback.
  Exposes `runReplayGuardConformance`, the helper the RM-E2 R22
  integration calls to qualify its wiring.

## 0.30.10

- Dreaming binding (lot 3-S1a): dreaming record, aggregate and query kinds
  registered under memory-binding-v2 in the manifest and the SQLite
  projection, with a pinned digest; dual-cursor watermarks and shadow gate
  state persisted by the local SQLite dreaming store, which enforces Point
  6A and refusal-extinction guards. The dreaming-local pass runner reserves
  passes durably, settles against an execution idempotency receipt and
  fences stale owners on recovery. The combined descriptor and scheduler
  wiring remain upstream dependencies. Engram peer pinned to 0.29.2.

## 0.30.9

- RM-E2 enrolment closures (`./node-enrolment`): every owner act — approve,
  deny and revoke — requires a fresh single-use site-login proof, bound to the
  RP client and to a verified issuance time, and the human status comes from
  that proof alone, never from a flag the host hands over.
- R22 `status` contract: `POST /enrolment/v1/status` answers a signed,
  read-only status and never starts, sweeps or audits. Replay uniqueness is
  enforced in process, behind the replaceable `ReplayGuardPort`
  (`createProcessLocalReplayGuard`); mesh-wide uniqueness remains the separate
  `replay-guard` capability (R24), which replaces the port without touching the
  authority.
- Proof-only HTTP surface: the module mounts the enrolment routes from the
  signed wire contract (`./node-enrolment/wire`, route constants and payload
  builders) and carries identity only, so no owner-writable state reaches the
  authority without its proof.
- Strict wire decoders and conformance vectors: one runtime codec per wire
  type, with exact key sets, enum membership and per-state outcome invariants,
  and a negative vector for every decoder.

## 0.30.8

- Row 22 memory projection (6A-S1c/S1d): the `/memory` namespace modules
  graduate from the gated owners to the provider catalog
  (`MEMORY_MODULE_RANGE`, `memory` in `CLUSTER_MESH_PROVIDER_MODULE_IDS`),
  delivered by the `./memory` leaf (`createMemoryAccessPort`,
  `guardTrackControlledWrite`) and the `./compose/memory` helper.
  `disabledNamespaceModule` now also accepts `/memory`.

## 0.30.7

- RM-E node enrolment (`./node-enrolment`): enrolment authority with store,
  ceremony router, single HTTPS PoP refresh, hard expiry, anomaly detection
  with habit memory, policy and revocation, and the public HTTP mount.

## 0.30.5

- Session context binding for memory (row 26, SJ-7c): one binding builder
  for both transports, mandate cases, pinned V-session carrier vector.

## 0.30.3

- New `./memory` leaf: `createMemoryAccessPort` (the `/memory` namespace
  access port) and `guardTrackControlledWrite` (the Track non-overwrite write
  gate). Records and their outbox units commit in one transaction; the outbox
  sequence and drain watermark are durable; draining is single-flight; the
  port reports a bounded degraded mode when the store is unreachable.
- `memory` graduates from the gated owners to the provider catalog, with the
  `./compose/memory` helper. Mandate verification on the memory path and the
  production storage composition are not part of this release.

## 0.30.1

- SECURITY: `runtime/h2a-mandate-verifier` now holds the signed bytes on both
  `_meta` carrier paths. Verification canonicalizes with NFC, but the
  `_meta`-only path returned the raw body as the carrier, so an NFD `_meta`
  carrying a valid NFC signature verified and authorization and audit saw bytes
  nobody signed. A `_meta` whose unnormalized JCS differs from
  `canonicalizeMemoryJcs(meta)` is now refused `INVALID_CARRIER` on the
  `_meta`-only and the header + `_meta` paths (the header path already
  refused it), and the verified mandate is built from the parsed canonical
  bytes, so verification, authorization, execution and audit see one text.
  NFC canonicalization, the refusal-code order, the authority checks, the
  GUARD and the golden vector are unchanged. No runtime caller exists on
  main, so current exposure is nil.
- Q1: `readH2AMandateCarrier` decodes the header with a fatal `TextDecoder`
  instead of `bytes.toString('utf8')`: invalid UTF-8 is refused
  `INVALID_CARRIER` rather than decoded with U+FFFD replacement characters.
- B3 option B: `StorageDeniedError` carries an optional typed
  `reason?: 'expired' | 'released' | 'not-retained'`, set at the three pin
  refusals of the generation runtime. The field is additive: no message and no
  other call site changes.
- PIN-E1: the Engram memory peer floor moves to 0.29.1
  (`>=0.29.1 <0.30.0`, catalog and peer range; dev pin 0.29.1). Engram 0.29.1
  adds `parse5` 7.3.0 as a runtime dependency.

## 0.30.0

- `listThreadComments` now orders comments by `(createdAt, commentId)` where
  `createdAt` is the comment's first revision `provenance.registration.registeredAt`,
  tie broken by `commentId` in C collation. Previously it returned chain-key
  (SHA-256) order, which is not chronological.
- Thread listing pagination cursor now encodes that `(createdAt, commentId)` key
  as a base64url JSON `{ v: 1, createdAt, commentId }` token. Old chain-key
  cursors are refused with the existing `invalid comments query continuation`
  error; callers must restart the listing from the beginning.
- Thread listing `states` now carry optional `author` (first revision
  `principal`), `createdAt` (first revision `registeredAt`), and `editedAt`
  (head `registeredAt` when revision > 1, else `null`). `by-resource` and
  `retained-headers` unchanged.


## 0.29.6

- Identity replica sync: a consent whose id, tenant, user and client match the
  source but whose `grantedAt` differs (an independent re-grant) is no longer
  an `identity_sync_conflict`; the replica converges `grantedAt`, and
  `revokedAt` when both sides are revoked, to the source value. Tenant, user or
  client mismatches still conflict. A local revocation is never resurrected.

## 0.29.5

- Accept `@sentropic/auth-hono` `^0.19.0` in the peer dependency range (the
  `site-login` subpath with request-bound step-up). Peer-range-only change; no
  source or API change. Bumped so the publishable-manifest guard does not
  reject the changed manifest at the already-published `0.29.4`.
- Admit `@sentropic/auth-hono@0.19.0` in the runtime catalog (`AUTH_HONO_RANGE` `>=0.15.0 <0.20.0`).

## 0.29.4

- Session turns: `sessions/turn` opens a turn whose deadline comes from the
  injected clock, `sessions/turn-claim` records the owning turn on the claim,
  and `sessions/turn-stream` streams the turn's messages and terminal state.
- `hono/session-contracts` and `hono/session-router` expose the mounted session
  turn routes, so the API host can serve a turn end to end.
- `code-mode/approval` resolves grantability and live binding before a code
  mode search hits, and refuses an unbound session turn pilot job instead of
  falling back to legacy dispatch.

## 0.29.3

- Workspace store V1: `@sentropic/cluster-mesh/workspace-store` exposes the
  key, receipt and broker ports for h2a, and the `workspace-store` provider
  loads through `loadWorkspaceStore(modules)` from
  `@sentropic/cluster-mesh/loaders/workspace-store` (range `>=0.29.1`).
- The local broker builds immutable trees without lifecycle scripts, fences
  leases and views with the durable lane generation, attaches and materializes
  lane `node_modules` views under a journaled switch, and collects only
  journaled staging and retired directories.
- `scripts/workspace-store-inventory.mjs` sizes the lane dependency inventory.

## 0.29.2

- Git-live row 14 (K5): `storage/generations` adds the kernel generation
  protocol (`generations-v1`): kernel-issued generation ids, `begin` captures
  the published pointer and its version, bounded sealing freezes input, and
  publication atomically switches pointer, metadata, projections, receipt and
  journal visibility (a stale base is `cas-conflict`; `rebase` keeps newer
  observations). Leased pins (`leased-snapshots-v1`) keep a retained
  generation readable until release or kernel-clock expiry, never renew, and
  refuse with `denied` once expired or released. `MemoryBackend.generationStore`
  is an optional port; SQLite and Postgres declare neither profile.

## 0.29.1

- Row 20 (6A-S1b): `runtime/h2a-mandate-verifier` adds the
  `H2AMandateTrustRootPort`, an embedded-local trust root hydrated from
  `h2a nhi export` bundles with immediate key revocation, and the fail-closed
  verifier of the signed `H2AEnvelope<H2AMandate>` (JCS + NFC digest, issuer
  role matrix, Ed25519 `instance` and `quorum` authorities, expiry, header vs
  `_meta` equality). `nhi` exports the trust bundle parser and SPIFFE id
  mapping. The shared golden vector V-mandate is
  `tests/fixtures/h2a-mandate.vector.json`.

## 0.29.0

- CA3b: comments services accept an optional `authorship` port, pinned with
  the other service ports. On `archive`, `restore` and `tombstone` the
  service passes it the acting principal, the principal who registered the
  object's first revision, the action, the archive kind and the targets; a
  refusal is `denied` (403 at the route). Without the port nothing changes.
  A personal archive reaches the port too, with `archiveKind: 'personal'`:
  whether any holder may archive for themselves is host policy.
  An idempotent replay of a committed lifecycle command returns its stored
  result before the authorship check, so retrying a tombstone never reads
  covered content; the replay changes nothing.
- Thread and annotation listings (`by-resource`, thread comments) return
  `states`, aligned with `records`, each carrying the shared archive state.
  Personal archives never show there. `@sentropic/comments` is unchanged.
- The self-qualified comments leaf range moves to `>=0.21.0 <0.30.0`.

## 0.28.4

- Accept `@sentropic/comments` 0.4 alongside 0.3 as an optional peer for comments storage.

## 0.28.3

- Row 19b (6A-S1a-2): `engram-memory` backends serve the generic
  `memory-binding-v2` metamodel keys: the four generic key families
  round-trip on SQLite and real Postgres, both backends reject a
  `track`-lineage record overwrite without its authority witness, and the
  durable workflow stores hold crash-window recovery and single-use
  `elicitation_ref` replay refusal.
- Record representations are immutable on both backends: an identical
  replay commits as a no-op and a differing rewrite is refused —
  `unauthorized` without the structural witness, `digest-conflict` after
  it — while the incumbent stays byte-for-byte.
- `transact` runs the caller's operation exactly once and returns the
  kernel receipt (`commitId` plus a growing `journalCursor`); zero-apply
  runs keep the kernel refusal. The memory SQLite port serves records
  only — unsupported reads answer `store-unavailable` — and persists its
  commit sequence, so the cursor is monotonic and atomic with the
  effects.
- Workflow transitions are guarded on their legal predecessors:
  confirmations bind the full session tuple, claims require a canonical
  non-regressing execution generation, reconciliation replays only the
  recorded receipt ref, and reservations carry audit ids.
- The track-overwrite guard is structural only (mandate shape,
  `track:control` right, predecessor revision against the incumbent): real
  Ed25519 mandate-signature verification is row 20 (6A-S1b).
- PostgreSQL gains the additive `003-metamodel-records` compound index
  (`scope_key` plus the six `entry_key` positions for `map_kind = 'record'`)
  with its manifest registry entry.
- Refresh the selected packaging fixture through the make target for the
  `0.28.3` candidate (PR #1111 method).

## 0.28.2

- Row 19 (6A-S1a-1, PR #1118): `engram-memory` declares the
  `memory-binding-v2` metamodel keys: the four generic key families
  (`memory-metamodel-node-v1`, `memory-metamodel-edge-v1`,
  `memory-ontology-template-v1`, `memory-control-verdict-v1`) indexed by
  scope, lineage, template id, version, digest and record id across the
  four lineages (`archi`, `h2a`, `track`, `engram`).
- The semantic manifest gains the pinned `metamodelContract` section (JCS
  canonical manifest, sha256, digest pinned from compiler output), and the
  metamodel digest is checked at import so a section edit without a digest
  update fails loudly.
- The PostgreSQL memory projection accepts the metamodel record keys at
  ordinal 0 and refuses malformed ones with `invalid-command` and zero
  writes; the v1 binding, its descriptor and the C6 declaration bytes stay
  frozen.
- Refresh the selected packaging fixture through the make target for the
  `0.28.2` candidate (PR #1111 method).

## 0.28.1

- Row 18 (6A-S0b, PR #1111): `session-db` and `engram-memory` additionally
  provide `fenced-writers-v1`, `immutable-boundaries-v1` and `scope-outbox-v1`
  on the durable SQLite backend through the extended root of
  `src/storage/sqlite/index.ts`. Fences, boundary manifests and journal
  segments stay owner-session-local and refuse loudly after reopen; committed
  ordinary state, the owner epoch lane and module identity survive close and
  reopen, with no sidecar table (`cm_meta`/`cm_ownership`/`cm_scopes` only).
- The public `SqliteKernel` gains `rotateFence`, `recoverOperation` and
  `recoveryEvidence` behind ownership asserts, provisions fences under the
  `fenced-writers-v1` claim, replicates the staged factory's descriptor guard
  for extended modules, and refuses the withheld staged-units, barrier and
  purge surfaces; the trio's claim meanings qualify the owner-session scope
  so their digests diverge from the durable Postgres claims.
- Refresh the selected packaging fixture through the make target for the
  `0.28.1` candidate after the `main` merge: fresh resolution inside the
  committed lock universe, `@sentropic/mcp-platform` resolved from the locally
  packed candidate with an integrity equal to the published `0.4.3` tarball.

## 0.28.0

- Comments listings CA0 (comments track review pending): `listByResource` and
  `listThreadComments` module services with `GET /threads/by-resource` and
  `GET /threads/:id/comments` canonical routes; new `by-thread` registered query
  over the comment header links, backed by the `comments_by_thread` index on
  `(scope_key, (links->>'threadId'))` (new `007-by-thread` storage asset);
  each listing authorizes `read` on the target
  before the query and returns authorized module records.
- Module catalogue admits the 0.28.x comments leaf (`>=0.21.0 <0.29.0`).

## 0.27.1

- Widen optional `@sentropic/engram` peer range from `>=0.22.0 <0.23.0` to
  `>=0.22.0 <0.29.0` in `package.json` and `src/modules/catalog.ts`
  (`ENGRAM_MEMORY_RANGE`, PR #1077), keeping the floor at `0.22.0` (cluster-mesh
  does not use the host-storage exports added in `0.23.0`).
- Bump `@sentropic/engram` `devDependencies` and functional CI peer-tool pin
  from `0.22.0` to `0.28.0`, and sync lockfiles and committed tool locks. Between
  `0.22.0` and `0.28.0`, `memory-substrate` `.d.ts` is byte-identical,
  `mcp-memory` has additions only, and `engram-memory/src` has no diff. Runtime
  dependencies are unchanged.

## 0.27.0

- Stable release of the 0.27.0 line (`0.27.0-dev.1` to `0.27.0-dev.3`, plus
  packaging and companion alignments since `0.26.0`). No public subpath is
  removed or remapped.
- Storage blob bridge contract (`./storage`, `src/storage/artifact-blob.ts`,
  PR #1003): export `ArtifactBlobPort`, `ArtifactBlobPlacement`, `BlobKey`,
  `BoundedBlobKeys`, `MaintainGrant`, and `ObjectBindingRef` for digest-verified
  create-only object storage across `db`, `s3`, and `db+s3` placements; harden
  PostgreSQL storage test fixture transaction cleanup.
- RM-0 remote contracts (`0.27.0-dev.3`, PR #1068): export the remote assembly
  contract, credit baseline, and WET-2.1 contract receipt from the package root
  (`src/remote/assembly-contract.ts`, `src/remote/credit-baseline.ts`,
  `src/remote/contract-receipt.ts`), including monotonic credit acks with
  bounds and `recordEnds` pruning, preserved upgrade responses with route
  precedence and lazy plugin validation, and fail-closed authority binding for
  multi-tenant stores and the prod tier.
- Optional peer range widening (PR #1053): widen `@sentropic/llm-gateway` from
  `>=0.19.0 <0.24.0` to `>=0.19.0 <0.28.0` in `package.json` and
  `src/modules/catalog.ts`, admitting `0.24.0`–`0.26.0` (PR #1056, PR #1059);
  `0.27.x` is admitted by the range but not yet qualified.
- Companion train alignment in the selected packaging fixture and boundary
  tests: `@sentropic/llm-mesh@0.38.11` (PRs #1044, #1049, #1050, #1063, #1071,
  #1072, #1073; admitted by existing `0.19.2 || >=0.22.0 <0.39.0`),
  `@sentropic/llm-gateway@0.26.0` (PR #1059), `@sentropic/comments@0.3.3`
  (open/closed thread status in PR #1052 and `./artifact-hono` subpath in
  PR #1057; admitted by existing `^0.3.0`), and `@sentropic/artifacts@0.2.28`
  (admitted by existing `>=0.2.0 <0.3.0`). Runtime dependencies are unchanged.
  The optional `@sentropic/engram` peer range is unchanged (`>=0.22.0 <0.23.0`).
- Extend the `comments` and `notifications` self-version ranges in
  `src/modules/catalog.ts` to `>=0.21.0 <0.28.0` so this released leaf admits
  itself; `0.28.0` remains refused until qualified.

## 0.27.0-dev.1

- T4a storage CMF-S1 structural blob bridge contract (`storage/artifact-blob.ts`):
  `ArtifactBlobPort` with buffer clone and SHA-256 pre-I/O check, conditional
  create-only puts, digest-verified reads, `CommonBoundedPage` keyset listing
  with opaque scope-bound integrity-protected continuations (CR-1/CR-2/CR-4),
  composite `db+s3` routing with union paging, maintain-right deletes (CR-5).

## 0.26.0

- Stable release of the 0.26.0 line (`0.26.0-dev.5` to `0.26.0-dev.27` below).
  No public subpath is removed or remapped; 13 subpaths are added:
  `./compile/contract`, `./notifications`, `./loaders/notifications`,
  `./sessions/relay`, `./identity/auth-hono`, `./ui/management`,
  `./ui/management-ports`, `./ui/auth-flow` and five `./ui/*.svelte` screens.
- Peer ranges widen: `@sentropic/llm-mesh` `0.19.2 || >=0.22.0 <0.39.0`
  (admits 0.38.x), `@sentropic/llm-gateway` `>=0.19.0 <0.24.0`,
  `@sentropic/auth-hono` adds `^0.18.0`. New optional peers for the UI
  screens only: `svelte ^5.0.0`, `@sentropic/design-system-svelte ^0.34.0`,
  `@sentropic/auth-ui ^0.9.0`. Runtime dependencies are unchanged.
- Behavior changes: `createUserAccounts` now disables and deletes accounts in
  `pending_admin_approval` (deletion refusal message reads `User must be
  pending or disabled before deletion`); `ClusterMeshProviderModuleId` adds
  `notifications`, so exhaustive host switches or records over that union
  need the new member.
- Extend the comments and notifications self-version ranges to
  `>=0.21.0 <0.27.0` so this released leaf admits itself. The next minor
  remains refused until qualified.

## 0.26.0-dev.24

- T5a CM providers, code only (flag-gated, no state move, no migration): CMP-L1
  gateway `pool`/`authResolver`/`dispatch` wiring with the app workload principal
  (GD-14), CMP-L3 in-process internal gateway wrapper, CMP-P1 versioned prompt
  registry (GD-7) with settings-seeded API adapter, CMP-E1 multi-app email port
  with allowlist/rate/audit, and CODE move of the object-type registry
  validation into `@sentropic/ubo-contracts` (private, no bump).

## 0.26.0-dev.22

- Merge `origin/main` (llm-mesh 0.35.0, llm-gateway 0.22.6, `<0.36.0` range) and refresh the
  `selected` packaging fixture lock for the merged tree. No functional change to the
  notifications module; version bump keeps the package above `origin/main` (`dev.21`).

## 0.26.0-dev.21

- Ops job-failure notifications (`notifications` module): frozen `OpsJobFailureV1` event
  contract (product `targetKey`, closed reason taxonomy, 1 KiB detail cap), pure incident
  state machine (dedup, 24 h digest, escalation at 3 consecutive failures or 24 h firing,
  1 h anti-flap, 10 mails/h/target cap, dead-man `stale`) and a `RecipientsPort` v1 backed
  by a validated platform declaration (target to account ids, never hardcoded emails).

## 0.26.0-dev.19

- Identity replica sync (`mapA4IdentitySource` provenance): legacy WebAuthn credentials carry
  no RP column while the app and the IdP registered into the same table, so the import stamps
  them only on a single-RP tier and fails closed otherwise (`CM_IDENTITY_CUTOVER_IDP_RP_ID`
  declared by the operator, compared against the tier `rpId`). Unknown or split provenance
  refuses the import instead of guessing.

## 0.26.0-dev.18

- GitHub App router (`createGitHubAppRouter`): responses carry `referrer-policy: same-origin`
  (was `no-referrer`). Under `no-referrer` a browser sends `Origin: null` on a non-CORS form POST,
  so the router's own enroll and rotation forms always failed the strict `csrf()` Origin check
  (`access_denied`). `csrf()` is unchanged: only the exact public origin passes, never `"null"`.
  Cross-origin requests (the manifest form to github.com) still carry no referrer.
- GitHub App manifest (`createGitHubAppEnrollment().prompt`): no `default_events` key. GitHub
  rejected the manifest listing `installation` and `installation_repositories` (it delivers both
  to every App webhook without a subscription); `hook_attributes` and the webhook handler are
  unchanged.
- GitHub App enrollment (`prompt`, `GET /github-app/:ref`): an `install` record with an App is
  re-prompted with a fresh one-time state (the previous one is overwritten, 10 minute expiry) and a
  link to `https://github.com/apps/<slug>/installations/new?state=<state>`, so a lost installation
  redirect is resumable. `prompt` now returns a `phase` discriminant (`manifest` | `install`).

## 0.26.0-dev.17

- Heavy-phase queue pod slots: `createHeavyPhaseQueue` requires `maxPods`; a `pod` ticket
  (`HeavyPhaseSlotKind`) is admitted while fewer than `maxPods` pods are present and then becomes
  the subject's pod hold (its pod base) until `hold(pod: false)`. A waiting pod slot reports
  `blockedBy: 'pods'` and holds back later pod slots only, never the phases of present pods; a
  memory phase that does not fit still holds back a later pod slot (strict FIFO on the budget).
- `PROVISIONAL_HEAVY_PHASE_COSTS_MIB.build` is 1370 MiB (was 1261): the measured clean-build peak at the
  1536Mi builder pod limit (1388.6 MiB) minus the 19 MiB pod base.

## 0.26.0-dev.16

- Heavy-phase queue: the provisional live reservation (`PROVISIONAL_HEAVY_PHASE_COSTS_MIB.dev`) is
  390 MiB (was 418), measured in one live pod cgroup with `MALLOC_ARENA_MAX=2` and
  `GOMEMLIMIT=256MiB`. The documented d2-4 budget is 1641 MiB with a 19 MiB pod base, so four
  lives fit one node and a pre-bundle still fits beside one live only. Admission rules unchanged.

## 0.26.0-dev.15

- Add a durable strict-FIFO heavy-phase queue per node (`runtime/heavy-phase-queue`, root export)
  with an injectable memory or Postgres store: admission when pod bases, live reservations,
  admitted phases and the phase cost fit the node memory budget, a build only with no other live,
  ticket TTL, `seed` after a restart and `status` with queue positions.

## 0.26.0-dev.14

- Add GitHub App enrollment with owner/scope/repository-bound callbacks,
  encrypted credential custody, selected-repository installation and a
  short-lived installation-lease broker for artifacts Git operations.
- Add App-key and webhook-secret rotation, bounded verification overlap,
  revocation fencing and host invalidation callbacks. Keys and webhook
  secrets remain in cluster-mesh custody; hosts compose their durable store
  and authenticated routes before enrollment and real-forge qualification.
- Invalidation identifies the superseded lease epoch, including retry after a
  notification or token-revocation failure. App-key rotation advances to a new
  epoch only after invalidation and revocation succeed, preserving both fresh
  leases and the immediate local fence on outstanding operations.

## 0.26.0-dev.5

- Add the A2.0b identity custody extension bundle (contract 1.1.0, atomic
  deletion 2.0.0): WebAuthn custody, unbound single-use proofs, digest-only
  invitations, bound login sessions with hash rotation, stable social
  subjects, id-preserving verification-material-preserving import and
  all-or-rollback atomic person deletion on both durable profiles.

## 0.23.0

- Allow STT-only dictation, TTS-only synthesis and independent stages alongside
  duplex. Guard the speech peer at 0.28 before import, and pin canonical content
  digests in profile selections, projections, reload history checks and consent.
- Add versioned `speechProfiles` to cluster configuration and the `./speech`
  subpath for exact catalogue projection and explicit quiescent rebind.
  Independent STT/TTS or native-duplex bindings support every declared
  provider/model/adapter and the five placements, with both microphone modes.
- Profiles carry opaque policy/account/resource/budget references; projection
  checks tenant, workspace, capabilities, media and egress without credentials,
  implicit fallback, microphone activation or gateway admission.
- Root exports the provider-free schema/decoder; importing `./speech` needs
  the optional `@sentropic/llm-mesh` peer with the L1 speech contract (0.28).
- Extend the unchanged comments leaf's self-version range to admit this
  additive minor. The next minor remains refused until qualified.

## 0.22.0

- Align manifest and runtime admission with spec r2 R4:
  `@sentropic/llm-mesh 0.19.2 || >=0.22.0 <0.28.0`. The exact Radar
  0.19.2 release is admitted; 0.20/0.21 remain excluded.
- Add the `engram-memory` module registration increment (contract
  `memory-binding-v1`): pinned semantic manifest, JCS/NFC codecs, fixed
  work limits, K7/K8/P3 first-proof validators and the public
  `@sentropic/cluster-mesh/engram-memory` leaf. Registry already holds
  0.21.0, so this additive feature ships as 0.22.0.
- Admit `engram-memory` in the shared storage module union with Postgres
  registration/storage factories and explicit host SQLite driver injection.
  Composition refuses with typed errors while G1b tables, the G1d provider
  seam and qualified durable profiles are unavailable; no fallback driver.

## 0.19.1

- Widen optional peer ranges to the PR1 durable/exact routing union:
  `@sentropic/llm-mesh >=0.22.0 <0.28.0` and `@sentropic/llm-gateway >=0.19.0 <0.22.0`
  in `package.json` and `src/modules/catalog.ts`. Retain the previously qualified
  `0.22.x`–`0.26.x` / `0.19.x`–`0.20.x` tuples while admitting `0.27.0` / `0.21.0`.

## 0.19.0

- Add the generic K1–K4 storage port and injected-driver PostgreSQL backend,
  with immutable boundaries, staged publication, retained receipts, visibility
  barriers, fenced writers, outbox and qualified purge profiles.
- Add comments M2 storage, import transport, complete typed receipt recovery,
  retained export/readback and canonical HTTP composition. Frozen comments M1
  remains unchanged; `@sentropic/comments@^0.3.0` is an optional peer.
- Export `./storage`, `./storage/postgres`, `./comments`, `./comments/hono`,
  `./loaders/comments` and `./compose/comments`; ship `assets/storage`.
- Pin runtime `@stablelib/sha256@2.0.1` for portable restartable digest state.
- Require a host-managed stable PostgreSQL cursor key. Verify asset-owned DDL
  with typed drift errors and explicit operator re-attestation. Core and module
  migrations have independent local version chains and explicit dependencies.
- Merge PR #679 first, then rebase this candidate and recheck/re-bump above
  main and npm before publication.

## 0.18.0

- Widen optional peer ranges to the #662 union: llm-mesh `>=0.22.0 <0.27.0`, llm-gateway `>=0.19.0 <0.21.0` (V7-M1). The strict published-tuple install test (`tests/packaging/tuple-strict.spec.ts`) proves a plain `npm install` with no `--legacy-peer-deps` escape.
- Add the production RFC 8693 exchange binding (`src/trust/token-exchange-http.ts`):
  authenticated form POST with `client_secret_basic` to the configured issuer,
  bounded timeout/body, no redirects, redacted errors, and full validation of the
  returned token (signature, issuer, exact audience, subject, workload `client_id`,
  mandatory `act`, scope subset, 300-second and subject-expiry TTL ceilings).
- Harden the exchange client: caller-supplied actors refused, empty requested
  scopes refused, exact target-audience allowlist and single subject-audience
  equality required at construction, workload `act`/`client_id` always asserted,
  `maxTtlSec` hard-capped at 300 seconds.
- Harden the mandatory cache: identity key (subject fingerprint/`jti`, origin and
  workload clients, environment, tenant, policy revision), bounded entries with
  insertion-order eviction, single-flight, subject/tenant invalidation hooks,
  early-use safety margin, and recomputed `expiresIn` on hits.
- `createDegenerateClusterMesh({ tokenExchange })` replaces `tokenExchangeIssuer`:
  `capabilities.tokenExchange` is `'available'` only after the binding plus policy
  passes its local preflight, `'gated'` otherwise. `available` proves only this
  trust/egress port, not registry or module delivery.
- Expose the MCP leaf entries `./mcp/registry`, `./mcp/stdio`, `./compose/mcp`
  and `./loaders/mcp` (`createMcpNamespaceModule`, `loadMcpPlatform*` loaders)
  against the optional `@sentropic/mcp-platform >=0.3.0 <0.4.0` peer (plus
  `@modelcontextprotocol/sdk ^1.31.0` for stdio).
- Add `./mcp/artifacts` (`createArtifactsBuiltin`) for the `sentropic.artifacts`
  provider and `loadArtifactsMcp` through `./loaders/mcp`. The selected leaf needs
  the optional `@sentropic/artifacts >=0.1.0 <0.2.0` peer and the MCP platform
  peer above; importing the root does not load artifacts.

## 0.16.0

- Post-#664 version bump strictly greater than npm (0.15.0) and main
  (0.15.0) for the same native Anthropic relay release train:
  cluster-mesh 0.16.0, llm-mesh 0.26.0 and llm-gateway 0.20.0. No runtime
  change from main's 0.15.0 (the live-storage registration export is
  inherited): keeps the `>=0.22.0 <0.27.0` / `>=0.19.0 <0.21.0` peer
  ceilings and qualifies the same train.
- Retain the previously qualified llm-mesh 0.22.x / llm-gateway 0.19.x tuple.
  Prereleases remain outside the window.

## 0.14.0

- Widen the optional LLM peer ranges to llm-mesh `>=0.22.0 <0.27.0` and
  llm-gateway `>=0.19.0 <0.21.0` for the native Anthropic relay release train:
  cluster-mesh 0.14.0, llm-mesh 0.26.0 and llm-gateway 0.20.0. The 0.14.0 /
  0.26.0 / 0.20.0 tuple is reserved and still unpublished.
- Retain the previously qualified llm-mesh 0.22.x / llm-gateway 0.19.x tuple.
  Prereleases remain outside the window; the old 0.21.x / 0.18.x skew is still
  refused. Existing topology and lazy-load behavior is unchanged beyond the two
  accepted ranges.
- Gateway 0.20.0 requires llm-mesh `^0.26.0`; upgrade those providers together
  and retain one physical llm-mesh shared with the gateway. mcp-auth
  `>=0.2.1 <0.3.0`, auth-hono `^0.15.0` and jose `^5.10.0` remain unchanged.

## 0.13.0

- Move the optional peers to the Lot D release tuple: llm-mesh `>=0.22.0 <0.23.0`
  (route quote API) and llm-gateway `>=0.19.0 <0.20.0` (opt-in budget admission).
  mcp-auth `>=0.2.1 <0.3.0`, auth-hono `^0.15.0` and jose `^5.10.0` are unchanged.
  The previous tuple (llm-mesh 0.21.x, llm-gateway 0.18.x) is refused at install
  (npm peer resolution: `ERESOLVE`, or the old pair dropped) and at runtime.
- **Behavior change:** the automatic topology guard of every leaf, loader and compose
  entry now also enforces the accepted peer ranges (llm-mesh entries: llm-mesh;
  gateway entries: llm-gateway and llm-mesh), on the copies cluster-mesh resolves.
  A static-leaf consumer with an out-of-range peer (partial bump, forced tree) now
  fails at first leaf evaluation with `ClusterMeshTopologyError`
  (`cluster_mesh_topology_invalid`, reason `incompatible_version`, message naming the
  installed version and the required range) instead of later. Previously only
  `verifyClusterMeshTopology` and the loaders checked ranges; it remains an optional
  earlier check. `sideEffects` lists the two new family guard modules. Range checks
  accept release versions only: prereleases never satisfy, `+build` metadata is
  ignored (npm parity).
- **Public union change:** the gated module ids `focus`, `cli` and `build-cli` are
  removed from `CLUSTER_MESH_GATED_MODULE_IDS`, `ClusterMeshGatedModuleId` and
  `ClusterMeshModuleId` (and from the module catalog and `probe()`/`snapshot()` maps).
  Reason: the owner removes cli, build-cli and focus from sentropic; focus is
  reintroduced only after an owner decision on who carries it. The `/cli` transport
  namespace of the Hono plugin is a separate contract and is unchanged.
- Lazy surface otherwise identical to 0.12.0: same leaves, loaders, compose entries
  and `cluster_mesh_topology_invalid` code. A standalone gateway host can project
  `/gw` at the root with `mounts: { '/gw': '/' }` (no source change).
- Packed qualification (`packaging.mk`): optional `SIBLING_ARCHIVES_FILE` (exactly
  `tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json`) resolves the train
  fixtures from sibling archives validated by the CI `loadSiblings` (receipts packed at
  the current commit) with registry fallback; a cluster-mesh receipt is the qualified
  candidate; the `selected` lockfile pins the registry URL and the sibling bytes'
  sha512; `check-train-lock-integrity` compares it with the published `dist.tarball`
  and `dist.integrity`. New packed cases: missing-jose refusal, old-tuple and partial-
  bump refusal at install (recorded npm outcome) and runtime, every leaf importing in
  single-tree and global topologies.

## 0.12.0

- Add the lazy LLM/gateway integration surface: static `export *` leaves
  `/llm-mesh`, `/llm-mesh/facade`, `/llm-mesh/enrollment`, `/llm-mesh/node`,
  `/llm-mesh/transport/cloud-code`, `/gateway`, `/gateway/auth` (service mode) and
  `/gateway/auth-hono` (session mode); typed loaders under `/loaders/*`; namespace
  wrappers `/compose/llm-mesh` and `/compose/gateway` on the existing synchronous plugin.
- Declare llm-mesh `>=0.21.2 <0.22.0`, llm-gateway `>=0.18.0 <0.19.0`, mcp-auth
  `>=0.2.1 <0.3.0`, auth-hono `^0.15.0` and jose `^5.10.0` as optional peers. The root
  keeps no JS or declaration edge to any of them; llm-mesh and llm-gateway gain no
  dependency on cluster-mesh. gateway 0.17.x is rejected.
- Add `createClusterMeshModules`, `ClusterMeshModuleUnavailableError`
  (`code: 'cluster_mesh_module_unavailable'`, recognize by code),
  `isClusterMeshModuleUnavailableError`, metadata-only `probe()` and optional
  `capabilities.modules` via `createDegenerateClusterMesh({ modules })`. F1 binding
  getters and all 0.11 exports are unchanged.
- Gateway auth loaders are startup preflights resolving mcp-auth/jose or auth-hono
  from the installed gateway location, so a missing or incompatible peer fails
  before bind instead of on the first authenticated request.
- Add a per-thread topology guard evaluated by every leaf/loader/compose entry and
  the explicit `verifyClusterMeshTopology()` preflight (`ClusterMeshTopologyError`,
  `code: 'cluster_mesh_topology_invalid'`). `sideEffects` now lists those entries.
  Re-evaluating the same file (HMR, test-runner module resets) is not a duplicate.
- The registry imports the metadata-resolved provider file; the root graph has no
  provider specifier, so bundling the root embeds no provider, auth or jose code.
- Qualified with npm only; esbuild is the tested bundler.
- Catalogue MCP, Track, memory and other capabilities as `source_unavailable`;
  their adapters ship in a later minor.
- Migration (h2a and other consumers):
  - Complete 0.9 → 0.10 (`commandRef`, strict keys, verified custody), 0.10.1 and
    0.11 adaptations first; move a 0.9 pin to 0.12.0 in the same artifact.
  - Adapt to gateway 0.18 `CallerAuthPort`/auth types, then replace specifiers only:
    `@sentropic/llm-mesh[/x]` → `@sentropic/cluster-mesh/llm-mesh[/x]`,
    `@sentropic/llm-gateway` → `@sentropic/cluster-mesh/gateway`; calls and
    `import type` stay unchanged.
  - Declare the selected peers in every manifest that imports a leaf; keep exactly
    one cluster-mesh and one llm-mesh shared with the gateway in the installed tree.
  - Await `loadGatewayAuth(modules)` or `loadGatewayAuthHono(modules)` and
    `verifyClusterMeshTopology()` before binding; catch native link failures at the
    existing dynamic runtime import.
  - Externalize `@sentropic/cluster-mesh` and `@sentropic/cluster-mesh/*` in tsup/esbuild.

## 0.11.0

- Add runtime binding availability reporting and gating for local devices and projections,
  including optional per-kind projection support and effective `localProjectionKinds`.
- Intentional type widenings: `capabilities.localDevices` and `localProjection` now
  return `'available' | 'gated'`; `GatedCapability` adds `local_devices`,
  `local_projection` and `device_denial`. Update exhaustive type checks accordingly.
- Accept a shape-checked, trusted injected NHI lifecycle, retaining the command-runner default.
- Forward optional attestation role/scope; reject empty and option-like role/scope/instance
  arguments with `InvalidNhiArgumentError` before command execution.
- Delegate optional device denial. The adapter now always exposes `denyDeviceCode`,
  although the interface remains optional; legacy ports throw
  `CapabilityGatedError('device_denial')`. Feature detection by method presence flips:
  presence no longer proves support; track the host binding or handle the gated error.
- Validate optional signed-projection timestamps on creation and resolution; add
  canonical signing bytes and opt-in strict expiry, maximum TTL and clock skew.
- Export `verifyCustodySignature` from the package root. This does not close F8,
  which requires a separate h2a-internal verify-only module.
- Document SemVer, the N/N-1 compatibility window and major/removal conformance gates.
- Preserve 0.10.1 inputs and port implementations; client-signed projections (F5) remain open.
- Add reusable h2a-facing conformance fixtures for the N/N-1 release gate.
- Migration: 0.9 → 0.11 requires the 0.10.0 adaptations (`commandId` → `commandRef`
  on the session-router wire, strict keys, mandatory custody).

## 0.10.1

- Add the signed message client with send, receive and acknowledgement helpers
  (PR #590; `85c207a2d`, `bdb0e644f`, version `cced28636`).
- Skip malformed or invalid-signature poison messages during client drain so
  valid later messages remain consumable (`056a5ec75`).

## 0.10.0

- Add bounded-local custody issuance, verification, lifecycle and trust-root ports
  (PR #586; `accf70c89`).
- Integrate M05 launch context and custody/gateway authorization into registration
  and the session router (`6fa1e2dcc`).
- Add M01 bounded-local messaging: authorization, delivery, acknowledgements,
  subscriptions, capacity/expiry handling, native drain and actuation handoff
  (`777c11f44`; version `c80a810ca`).
- Reject deferred custody actuation at the messaging handoff (`aafa965c8`).
- These historical runtime contract changes require consumer adaptation from 0.9;
  they predate the compatibility policy introduced in 0.11.0.

## 0.9.0

### Changed

- Breaking: verified invocation contexts now require custody; missing custody is
  denied with `custody_required`.
- Breaking: actuator ports require `probeState`, actuation results require
  `outcome`, and session control ports require `instructions`.
- Breaking: registration authorization now uses the `authorize(context, action)`
  signature.
- Breaking: actuation adds the contract-level `deferred` outcome. The current API
  consumer cannot store it until a future owner-gated control migration.
- Breaking: `/auth/session/control/*` bodies now require `commandRef`. A body with
  both `commandId` and `commandRef` is accepted and `commandId` is ignored; a body
  with `commandId` alone returns HTTP 400.
