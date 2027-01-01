# @sentropic/remote

Remote-control product package: server, broker, catalogue, terminal UI and audit
sinks (RC1), plus its Cluster Mesh feature: namespace module, HTTP transport and
WebSocket/trunk upgrade bridge (RC2). The package is private and is not published.

## Source of truth

The files pinned in `equivalence.json` (`src/`, `tests/`, `deploy/`,
`Dockerfile`, `tsconfig.json`) were relocated from `apps/remote` in
`sentropic-apps` at commit `b0a2fcc534a182ca622a661878f7ec73e8800fbb`. The
baseline is executable: `equivalence.json` pins the current SHA-256 of every
relocated file, lists every post-relocation addition by name, and
`tests/relocation-equivalence.test.ts` fails on any drift, addition or removal.

The additions include the Cluster Mesh feature (`src/server/feature.ts`, `mesh.ts`,
`mesh-transport.ts`, `mesh-upgrade.ts`, `stream-bridge.ts`), the deploy documents and tests.
`Makefile`, `scripts/`, `package.json`, `package-lock.json`, `equivalence.json` and this file
are the sentropic wiring; they are not relocated.

## Cluster Mesh feature

- The module owns the `/apps` namespace, which the Remote public origin maps to `/`.
  `@sentropic/cluster-mesh` owns the mount resolver (`./hono/mounts`) and the
  upgrade bridge (`./hono/upgrade-bridge`); this package consumes the namespace
  contract and duplicates neither.
- The shipped entrypoint (`src/main.ts`) serves its public listener through this
  composition (`src/server/mesh-host.ts`): one runtime generation per process, the
  feature at the origin root through the mesh plugin, both WebSocket paths through
  the upgrade bridge. No other listener carries Remote; only the private health
  port stays outside the mesh.
- A disabled feature creates no factory, no route and no upgrade path.
- WebSocket and trunk upgrades reach the broker with bounded backpressure,
  disconnect propagation and generation drain.
- On its own origin, the host passes `dedicatedOriginClaims` (`/`, `/assets`,
  `/api/v1`) as `claims`. `/` claims the exact root only, never a wildcard: any
  path outside the claims stays with the host. Every other spelling of a root
  claim is rejected at preparation.
- Every invocation carries the generation of the bound runtime. A verified
  context from another generation is refused with 403, on HTTP and on upgrades.
- A drain, an admission timeout and a departed client cancel a pending admission.
  `maxPendingUpgradeAdmissions` counts authority operations until they settle, so
  an authority that never answers keeps upgrades refused with 503.

## Live code chat commands

The workstation must share this session for live chat. Bootstrap and stream
requests identify the current terminal mapping with `X-Remote-View`. Request
approval controls with `X-Remote-Server-Tool-Approval: 1` on both reads.
Keep the view reference and pending decisions in memory only.

Send same-origin JSON POSTs under `/api/v1/chat` with the owner session,
`X-Remote-View`, `X-Remote-Epoch`, `X-Remote-Revision` and `Idempotency-Key`.
Use the current decimal controller epoch, a colon and a random UUID for the
key. Reacquire control on a new source revision or a gap. Both actions share
the PTY input queue, the connection's step-up grant and the durable audit gate.

| Path | JSON body | Workstation record |
| --- | --- | --- |
| `/sessions/:sessionId/messages` | Literal `content`, optional `clientCapabilities.serverToolApproval` boolean | `sx.input` with the key as `inputId` |
| `/sessions/:sessionId/answers` | The card's `approvalId` handle and `argsDigest`, a `decision` of `allow-once` or `deny`, and with `allow-once` on a card of questions the `answers`, one for each question in the order of the card | `sx.permission` with `allow` (one use) or `deny`, the private request ID, the controller epoch and the end of the grant |

A card of questions holds one to four of them. One entry of `answers` is
`{ "options": [0, 2] }`, the zero-based places of the chosen options: one for a
single choice, up to 16 different ones for several. Or it is
`{ "options": [], "words": "…" }`, the person's own words. They cannot be blank
and hold no control character except tabs and line feeds. The site checks this
form. The workstation compares each answer with the question that it holds.
Questions that cannot be answered here are shown whole, with their options and one
line: "Answer on your workstation."

The older `/messages/:messageId/approvals/:approvalId` address answers
`400 invalid-request` after the origin, session and view checks, and sends
nothing. While the broker keeps its in-memory claims, one answer leaves per
native request across all views of a session instance. A resolution or turn
end on a tracked display releases its live claim. The site retains a hash of
the consumed native request until its latest advertised expiry, including
reoffers under new displays.
There are 64 live claims per site session and 2,048 globally. Including
retired IDs the bounds are 2,048 and 65,536 respectively. Capacity refuses
new answers without evicting live claims. A replacement, resolution, turn end
or capability change withdraws the offer immediately in the view that sees it.
Another tab withdraws its card when its own stream catches up. The workstation
refuses a late answer for a request that has already ended. A broker claim can
also suppress handles for the same native request across views. Their stream
readers get an `approval_offers` status with the handles that still stand. A
handle suppressed by another view's claim answers `409 already-claimed`.
When that claim is refused before dispatch, eligible views reoffer the open
request. A handle the site never saw used stays the same. The site replaces
handles it refused with a non-retryable result before dispatch. If the page
loses its POST, its card stays uncertain and directs the reader to the terminal.
Cards show the expiry the site enforces, the earlier of the first and the latest told.
The audit of an answer records no size, decision, option or word. An answer
leaves only on a link that answers its pings, with room left for
the receipt and fewer unread records than free slots; otherwise the site
answers `503 unavailable` and keeps the request. The site's startup guard also
returns this explicit refusal when it blocks an answer before dispatch. The
card becomes tappable again and prompts the reader to retry in a moment. One record
that arrives between two reads of the page does not refuse a tap. The site cannot see
records already in flight against the remaining credit: the workstation
reserves the receipt's record before it writes an answer and, without room,
refuses `not-taken` and writes nothing. That receipt leaves the card closed
and directs the reader to the terminal.

Send preserves whitespace and Unicode. Blank text, control characters and
multiline input are unsupported. The HTTP body is limited to 16 KiB. Remote
budgets the entire 8 KiB wire record including escaping and the largest hop
counters. A missing native capability yields an explicit refusal.

A 202 response means pending. Follow the matching `inputId` or `approvalId`
in delivery status events or the bootstrap `receipts` array. Only the native
source confirms delivery to the workstation. A permission response says
nothing about the tool result. Keep the draft on refusal. A lost link or 30 seconds without a receipt
means uncertain. Never resend automatically. A late acknowledgement can
reconcile a live receipt without a second effect or a second audit result.
The site parks the phone channel for 30 seconds. A valid cursor on the same
authorized channel can restore an answer matcher whether timeout or disconnect
came first. A different producer, an invalid cursor or a phone offline beyond
parking leaves delivery unknown (`uncertain`). A new channel cannot inherit
the old channel's receipts. The phone keeps the unknown outcome independently
of any new card.

The broker keeps reservations, claims and receipts in memory. It holds at most
2,048 command reservations and exposes the latest 64 receipts for the current
view. Completed entries expire after two minutes.
Identical requests return the cached result. A concurrent request, a changed
body or a conflicting decision returns 409. A broker restart invalidates old
views and handles and can allow a fresh view to offer a request again. The
workstation enforces single use. Revoking control leaves a short window before
the workstation withdraws an already published answer file. Reconciliation marks
orphaned intents uncertain and never dispatches commands. Audit rows contain
operation and scope metadata only. No chat transcript is written to storage.

## Gates

Run from the repository root, `ENV` last:

```bash
make -f packages/remote/Makefile build-remote ENV=test-remote
make -f packages/remote/Makefile typecheck-remote ENV=test-remote
make -f packages/remote/Makefile lint-remote ENV=test-remote
make -f packages/remote/Makefile test-remote ENV=test-remote
make -f packages/remote/Makefile test-remote SCOPE="tests/broker.test.ts" ENV=test-remote
make -f packages/remote/Makefile test-remote-workspace ENV=test-remote
make -f packages/remote/Makefile test-remote-packed ENV=test-remote
```

| Gate | Installation | Cluster Mesh under test |
| --- | --- | --- |
| `test-remote` | package lock, registry packages only | published 0.30.18 plus the workspace bridge sources |
| `test-remote-workspace` | root lock, hoisting and root overrides | nested 0.30.18 plus the workspace bridge sources |
| `test-remote-packed` | package lock re-resolved by npm with the contracts and cluster-mesh archives packed from the same commit | packed candidate, through its `./hono/upgrade-bridge` export |

`test-remote-packed` installs both archives together in an isolated copy of the
package, through the frozen registry of `scripts/ci/locked-consumer.mjs`. Then
`scripts/verify-packed-consumer.mjs` checks the resolved versions and integrity,
the single contracts copy and `npm ls`, before the build and the suite.

Suites that need PostgreSQL skip without `REMOTE_DB_SERVER_URL`. Their gate is
`test-remote-db`, which refuses any skipped test. The deployment gates need Docker
and `kubectl kustomize` only; every Node command runs in a pinned container on the
committed package lock:

| Gate | Scope |
| --- | --- |
| `test-remote-manifests` | source graph and both tier renders |
| `test-remote-pipeline` | vendored policy linter, workflow fixtures and the repository `ci.yml` |
| `test-remote-db` | the rendered migration Job script, applied twice, then the per-role database witness |
| `build-remote-image` | the Node 26 candidate image, from the packed contracts and cluster-mesh archives |
| `test-remote-image` | that image under the rendered pod contract: startup, durable audit append, restart, wrong writer DSN |
| `test-remote-browser` | that image driven by a real Chromium: sign-in, the workspace label from `cm_identity`, control, refusal, cancellation, two tabs at once, challenge expiry, control outliving its passkey proof |
| `test-remote-interop` | that image holding a trunk with the published h2a workstation client: handshake, renewal, kill, hard expiry, drain |

CI runs the package checks, the deployment checks through `test-remote-db` and
the source browser suites (`test-remote-login`). The last four targets are local only. CI no longer builds or publishes the
Remote or Joint image. No new fix for Pages or Remote can be published until
the generic cluster-mesh image exists.

The last three targets run `REMOTE_IMAGE` (default `sentropic-remote:$(ENV)`)
as built or pulled, on a database the real migration Job prepared. The browser gate
puts the edge rules of the platform request in front of it and the identity provider
on its own origin. It waits for the two real 300-second expiries. Screenshots and
certificates stay in `tmp/remote-candidate-run-<ENV>/gate`.

The interoperability gate installs the exact published `@sentropic/h2a` package
with registry integrity from `tests/interop-gate/h2a-client/package-lock.json`
and disables lifecycle scripts. It checks 20 cases against the candidate.
The tap records both directions without rewriting authentication, catalogue
rows, identifiers or deadlines. Separate probes inject a kill, an expiry notice
and a ping on live links to check the workstation's response.

The expected failure list in `tests/interop-gate/expected-failures.json` is empty.
Strict mode (`INTEROP_STRICT=1`) is the default. Every case must pass exactly once.
One expiry case delays client timers by one second so the broker notice arrives
first. The other uses the workstation's normal timers.

A suite that reads files above this package lives in `tests/repository` under the
`.repo-test.ts` suffix, so no installation topology selects it.

## Dependencies

### Browser archive provenance

The `validate-remote` job in `.github/workflows/ci.yml` uses its checked-out
commit for both the server and the page. `pack-remote-candidates` depends on
`remote-page-candidate`, which invokes the guarded root `pack-chat-ui` build.
It compiles the pane with Remote's standalone lock and writes
`tmp/remote-candidates/page/sentropic-chat-ui-1.7.0.tgz`.

The pane and the Remote shell use the published
`@sentropic/design-system-svelte@0.75.2` through the
`@sentropic/pane-design-system-svelte` alias. The standalone and workspace
locks pin the same npm integrity. Only Chat UI needs a page archive.

Remote pins the version in `config.chatUiCandidate` and the archive SHA-256 in
`config.chatUiSha256`. Make and the Dockerfile check the digest before extraction.
For an update, run `make pack-chat-ui PACK_DESTINATION=tmp/check-page-a ENV=test-remote-pane`
and repeat with a second empty destination. Verify the digests agree, then
update the pin, archive name and source revision together. The runtime image
takes only the built browser files from the build stage.

Once the pane is published, install the exact `@sentropic/chat-ui` version in
Remote's devDependencies and regenerate both locks. Remove the Chat UI archive,
digest and extraction steps. Cluster Mesh retains its optional peer range for 0.34.

### Server packages

- `tests/image-contract.test.ts` requires exact pins that match registry entries in
  the package lock. `@sentropic/cluster-mesh` therefore stays on the published
  0.30.18 until 0.32.0 is published. The Remote manifest pins the required
  mesh candidate in `config.clusterMeshCandidate`. Registry gates compile
  `#cluster-mesh/trunk` from that sibling under the source condition.
  Packed checks and the runtime image verify the archive version and use
  its public `@sentropic/cluster-mesh/trunk` export.
- 0.30.18 has no `./hono/upgrade-bridge` export. Sources import it as
  `#cluster-mesh/upgrade-bridge`: the default target is the package export, and the
  `cluster-mesh-sources` condition, set by the registry gates only, selects the
  workspace sources. The condition and `src/server/upgrade-bridge.d.ts` go away with
  the 0.32.0 registry pin.
- `@sentropic/contracts` is a peer dependency: the mesh and Remote must share one
  copy, because its identifiers are nominal types.
- `make -f packages/remote/Makefile lock-remote` is the only way to author the
  package lock and the lock of the h2a client. It is refused in CI.

## Not relocated

The `sentropic-apps` `Makefile`, `package.json` and `package-lock.json` are replaced
by this package's wiring.

## Deployment

[`deploy/README.md`](deploy/README.md) is the deploy contract. The platform request
and the rollback runbook are linked from it.

## Workstation link question

After a cut, a workstation that supports it asks the site whether its previous
link is closed instead of waiting 47 s. `REMOTE_TRUNK_LINK_QUERY` (`on` by
default, or `off`, read at boot) turns the offer off without a new image. See
[Workstation link question](deploy/README.md#workstation-link-question) for the
rule and the rollback.

## Control readiness and database outages

Monitor `GET /readyz/control` on the private health listener (port 9090).
It returns 503 during predecessor fencing, lost authority, a control latch,
pending restrictions, pinned key revocation or audit saturation. It returns
200 when the broker can offer control again. Use `/healthz/control` for details.
Keep Kubernetes on `/readyz` for routing and `/livez` for liveness so the owner
can still reach the emergency stop and passkey recovery routes.

Both listeners bind before the first database request. The joint worker
can report `listening` immediately. Until enrollment and the generation
claim succeed, a phone with a valid owner cookie can load the shell,
assets and read-only session probe and send a stop. New logins, data and
reopening wait for the claim. Health probes stay available. Each retry keeps the boot ID and the
observed predecessor. A lost reply cannot supersede its own worker.

If the revocation store fails or times out, a valid owner cookie can still load
the shell and its assets, read the minimal `/auth/session` response marked
`verified: false`, and submit `POST /api/v1/kill` from the exact site origin.
Sign-out can still be retried. Other routes return 503 for that cookie, including
new browser WebSocket upgrades. A known revocation invalidates the cookie for Stop.

The next heartbeat starts two seconds after the previous request. Checkout
and execution share a 1.5 second monotonic deadline. A failed attempt discards its
connection and retries once immediately with a fresh clock sample. Only a
timely response matching the running generation and boot can renew authority.

When authority expires, grants and leases end. The same running boot can
accept fresh control after a timely heartbeat confirms its generation and boot
ID. The journal must commit a probe at startup and after each outage.
A replacement waits seven seconds to outlive earlier authority, verifies
the current row and waits for the workstation's authenticated list. An
interrupted drain needs no action. A missing row blocks service. The site
logs the fault and retries while an operator restores the verified row.
Replaying the migration cannot seed an existing table.

Before sending a stop, the page must store a random `orderId` (16 to 64
base64url characters) and `revokeKey: false` locally. On reconnect it must repeat
the same authenticated JSON `POST /api/v1/kill` before opening anything.
A valid `Idempotency-Key` header takes precedence. If the header is missing,
empty or invalid, the server uses a valid body `orderId`. If neither is valid,
the server generates an ID that the page learns only from the reply.

The site fences immediately and stores the ID and outcome atomically in
`control_orders`. Only HTTP 200 with the matching ID, `ok`, `persisted` and
`enforced` true confirms the stop after the predecessor barrier. On HTTP
503 (`stop-pending`, `Retry-After: 2`) or a lost reply, keep the order and
retry. A 409 `order-lifted` retires an old order without reapplying it.
`conn.state.orderId` identifies the latest pending or current saved stop.
It is absent after release or for a legacy stop without an ID. Treat
`persisted: false` as pending. Connection hints never acknowledge an HTTP order.

A site stop closes the workstation link silently.
New links get retryable `handshake_busy` with `retryAfterMs: 5000` before
`ready`. The same running client keeps its pairing and shares. After the
owner reopens with a passkey, its next retry can serve the same session.
An older tab can still send `revokeKey: true`. The site performs the same
stop and records `revoke-request-ignored` with the order ID. When the site
generates the ID, it returns `workstationAcked: false` so older tabs recognize
the receipt. Orders with a valid client ID omit `workstationAcked`.
Key bans remain enforceable through the mesh.
A local workstation stop stays local.

During a site stop, a renewable pairing gets HTTP 503 with `Retry-After: 5`
on `/enrolment/v1/refresh`. Revocation and quarantine still return 403.
Workstations 0.48.3 and 0.48.5 only retry the signed trunk handshake. Their
worker ends at the earliest `ready.hardExpiresAt`, so that field carries the
earliest site, pairing or refresh limit. Every socket and authority grant
still ends by its link deadline. A passkey release records the fingerprints
of the authenticated links cut by that stop. If their link authorization
lapses, they can authenticate again for one link interval measured from
the release. Reconnecting cannot extend it. The original pairing, service
permissions, revocations, refresh deadline and site expiry still apply.

When a previously verified workspace stops answering, the first missed check
starts a ten-second grace period. Expiry releases control and pauses the open
terminal. If the broker still has a verified share, it keeps the first open
pending during a missed check or an unconfirmed heartbeat. The page receives
a retryable error with `resuming: true`. The broker keeps the delivered cursor
and forwards no output, terminal credit or input while waiting. Repeated
opens cannot queue a second subscription. No input is replayed.

Only a heartbeat that reads the running owner and restrictions under a share
lock can restart a held observation. A replacement workstation link must also
provide its first verified list. An unchanged share resumes from the page's
cursor. A missing share or explicit refusal closes the terminal immediately.
Readiness checks, state refreshes and the periodic sweep cannot restart replay.

A replay marker at the delivered cursor preserves any partial record. A
`term.gap` that skips output signals loss unless the workstation supplies
the screen and scrollback with `filled: true`. The broker passes this optional
boolean to the page so it can reset the screen without a loss warning.

After the last pending restriction commits, the broker sends every connected
page an updated `conn.state` immediately, including the saved stop generation.

The browser keeps an admitted terminal open on these two notifications.
`s` is the next sequence number on that browser connection and `ch` is the
terminal channel.

```json
{"v":1,"s":14,"t":"err","ch":2,"code":"broker-generation-unconfirmed","retryable":true,"resuming":true}
{"v":1,"s":15,"t":"err","ch":2,"code":"broker-superseded","retryable":true,"resuming":true}
```

Clock uncertainty is audited as `clock-uncertain`. The native clock must
agree with PostgreSQL time on a fresh locked heartbeat. A superseded
broker retires the channel synchronously and closes the browser socket with
1001. On reconnect the page waits for the same terminal and share in the
new broker's verified list before requesting its cursor. Neither path
restores control or retries a command.

On a link that comes back, the page first waits for a `conn.state` in `full`
mode without `killed` or `quarantined`. Only that state tells it of a stop
that it slept through. Until then it sends no `resume` or `term.open` for its
open terminal, even after "Try again". The site must send that state on the
same link when a hold or a quarantine ends, or the terminal never resumes.

"Stop all" gives its order a number, and the browser keeps it before it
leaves. The page sends the same order again every two seconds, to whichever
server answers, until a reply confirms that the site has written it. A reload
or a new sign-in does not lose it. Until then the page opens nothing. This
needs a server that answers with `orderId` and `enforced`: an older one never
confirms a stop, and the page goes on asking.

After two minutes without its workstation, the page tells the person to start
Remote again there. It gives the commands only when `GET
/api/v1/enrollment/site-connection` returns every value. Production does not
return `enrolmentRef`, so its page gives no command.

A definitive restriction ends the subscription with a reason on the exit.

```json
{"v":1,"s":16,"t":"term.exit","ch":2,"sid":"s1","reason":"node-quarantined"}
```

The browser exit reasons are `killed`, `node-quarantined`, `public-key-revoked`,
`restrictive-pending`, `timebox-expired`, `session-expired`, `not-opted-in`,
`stale-incarnation` and `opt-out`. A missing or disabled share gives
`not-opted-in`. An explicit workstation withdrawal gives `opt-out`.
An ordinary program exit can still omit `reason`.

Read `payload.reason` in `audit.events` for `broker-authority-expired`,
`broker-generation-unconfirmed`, `clock-uncertain` and `broker-superseded`.
The server also logs each cause locally. If the writer fails, the next
durable `audit-probe` carries the last unwritten lease cause for that boot.

| Reason | Meaning |
| --- | --- |
| `no-answer` | A connection or query failed without a usable reply. |
| `timeout` | The renewal missed its deadline. |
| `clock` | Clock qualification failed or the configured time limit was reached. |
| `superseded` | The conditional renewal matched no running row for this generation and boot. |

The page receives the current restriction in `conn.state.reason`. The optional
`conn.state.lastStop` contains `{ reason: "owner-kill", at: number }`.
The time is Unix epoch milliseconds at the owner stop.
This display history survives a successful owner release.
It is absent before the first recorded stop. A temporary outage adds no stop.
