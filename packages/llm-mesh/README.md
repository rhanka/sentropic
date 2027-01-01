# @sentropic/llm-mesh

Provider-agnostic model runtime, enrollment, and routing control plane.

`@sentropic/llm-mesh` owns provider/model capabilities, enrolled account
eligibility, credentials, health, routing policy, affinity, and the versioned
model-equivalence council. It returns opaque route plans and prepared attempts;
neither a gateway nor another consumer receives provider credentials or raw
account identifiers.

## Public Scope

- Providers: OpenAI, Google Gemini, Anthropic Claude, Mistral, Cohere.
- Auth sources: direct token, user token, workspace token, environment token,
  Codex account, Cloud Code account, and Claude Code account.
- Normalized stream events: `reasoning_delta`, `content_delta`, `tool_call_start`, `tool_call_delta`, `tool_call_result`, `status`, `error`, `done`.
- Provider adapters: OpenAI, Gemini, Anthropic Claude, Mistral, and Cohere.
- Enrolled runtimes: `CodexRuntimeClient` and `CloudCodeRuntimeClient` execute
  canonical requests without exposing their account tokens.
- Routing strategies: last successfully enrolled first (default), ordered, or
  round-robin across new affinities only, with per-model/capability/intent rules.

Caller authentication, wire translation, financial metering, and response
commitment remain outside this package. CLI enrollment uses an encrypted local
keyring; portal mode remains injection-only. Override the CLI keyring directory
with `SENTROPIC_LLM_MESH_KEYRING_DIR` when runtime isolation requires it.

## Live speech contract (v1)

`@sentropic/llm-mesh/speech` exports the provider-neutral duplex contract; the
same surface is available from the package root. This is a contract release;
engine adapters, configuration projection and runtime qualification follow in
their own lots.

```ts
import {
  negotiateSpeech,
  isValidSpeechAudioFrame,
  type SpeechAdapter,
  type SpeechSessionReceipt,
} from '@sentropic/llm-mesh/speech';
```

| Surface | Exports / semantics |
| --- | --- |
| Engine selection | `SpeechBinding`, `SpeechPlacement`, `speechPlacements`, `SpeechPipeline`, `SpeechMicMode`, `SpeechStage`; exact provider/model/artifact/adapter revisions and placement, optional opaque account/resource references |
| Configuration and target | `SpeechConfigurationReference`, `SpeechTarget`; profile/config/policy revision, session/source/controller and consent identity |
| Media | `SpeechAudioFormat`, `SpeechEventMetadata`, `SpeechInputFrame`, `SpeechOutputFrame`, `SpeechPlaybackProgress`, `isValidSpeechAudioFrame`; binary bytes, explicit clock domain, epochs, sequences and sample accounting |
| Transcripts | `SpeechTranscriptPartial`, `SpeechTranscriptFinal`, `SpeechTranscript`; UTF-16 replacement range and hypothesis revision, separate immutable final with audio interval/language |
| Duplex port | `SpeechSessionRequest`, `SpeechSessionReceipt`, `SpeechSessionState`, `SpeechCommand`, `SpeechEvent`, `SpeechSession`, `SpeechAdapter`; admitted receipt before media, async events plus independent write/control paths with AbortSignal |
| Capabilities | `speechCapabilityNames`, `SpeechCapabilityName`, `SpeechUsageUnit`, `SpeechCapabilities`, `SpeechNegotiationRequest`, `SpeechNegotiationResult`, `negotiateSpeech`; per-tuple evidence and ordered exact-format negotiation |

`getModelSpeechCapabilities(providerId, modelId, catalogue?)` returns all exact
tuples from an independent `SpeechEngineCatalogue`, through root and speech
exports. Open `SpeechEngineIdentity` strings accept STT/TTS engines without LLM
profiles; each model can expose multiple adapters, revisions and placements.
The default catalogue holds the voice of the device alone (`./speech/voice`). No provider speech
claim is inherited by chat models. An empty result is unqualified. Audio input does
not advertise streaming STT, synthesis or duplex output. A required capability
passes only with `supported`; `partial`, `unknown` and `unsupported` refuse.
Negotiation never substitutes another engine/model/placement, and performs no
authorization, account admission, spending or configuration mutation.
Languages, voices and regions require membership in their declared supported
sets; account/resource references remain with the selected session binding.
`reviseSpeechTranscript` applies UTF-16 partial patches to a display projection,
ignores stale/invalid revisions and preserves the first final. It does not submit
an agent turn or own the coordinator's durable reconciliation.

PCM16 little-endian mono supports negotiated 16/24/48 kHz; Opus is an explicit
alternative, never an implicit conversion. Frame validation checks local
metadata and PCM byte/sample agreement. The coordinator owns monotonic ordering,
bounded queues, playback clamping, transcript reconciliation and deduplication.
Provider `audio.output_done` means generation ended, while `provider.cancelled`
acknowledges only the speech provider. Neither proves playback completion or an
agent/tool stop. Durable interruption fences and effect outcomes belong to the
agent-control/core and gateway lots. No provider model is qualified by this
release; cluster-mesh L1c remains the authoritative configuration surface.

`CloudCodeRuntimeClient` projects function parameter schemas onto the JSON
Schema subset accepted by the Cloud Code Gemini wire. Tool names, properties,
required fields and supported constraints are preserved; unsupported
validation-only keywords are omitted before dispatch rather than causing an
upstream 400 for rich Claude Code tool catalogs.

## Routing policy

`DEFAULT_ROUTE_POLICY` uses the latest successful enrollment, a strict sticky
account, same-transport preference, at most three attempts, and a five-minute
negative-health cache. `retest-preferred` is the default fallback mode: a failed
preferred route is suppressed until its TTL expires, then tested again.
`one-way` promotes a successful fallback instead. Override `negativeCacheTtlMs`
between 1 second and 1 hour.

Suffixed Claude launch aliases expose the owner-ratified Codex and Cloud Code
targets returned by `createCanonicalTargetCandidatesResolver()`. An ordered
policy can therefore place either enrolled transport first and keep the other
as bounded pre-byte fallback. Bare provider model ids remain provider-faithful;
these explicit alias routes do not create general model equivalence.

Equivalent-account rotation is disabled by default. Enabling
`rotateEquivalentAccounts` may move an affinity to another account and lose
provider-side prompt/session cache continuity; such a move is exposed as an
audited rebind with `cacheContinuityRisk: true`. Mesh preserves account and
stable-session affinity, but does not claim or manage a provider prompt cache.

The built-in equivalence council fails closed: a model is either covered by
fresh benchmark evidence or explicitly excluded. Update its pinned source and
generated artifact together:

```sh
make refresh-llm-model-equivalences
make check-llm-model-equivalences
```

Create the gateway-facing planner from the same facade that owns enrollment:

```ts
import { createLlmMeshFacade } from '@sentropic/llm-mesh/facade';

const facade = createLlmMeshFacade({ mode: 'cli', configResolver });
const routePlanner = facade.createRoutePlanner(runtime, {
  affinityAudit: (event) => audit.write(event),
});
```

Every completed enrollment persists its `ownerScopeRef`. The planner lists and
prepares only accounts whose owner scope exactly matches the authenticated
`VerifiedRoutingSubject`; changing a bearer/session principal does not change
that owner scope or its affinities. Older local keyring records that predate
owner tagging fail closed unless the host explicitly binds them once:

```ts
const facade = createLlmMeshFacade({
  mode: 'cli',
  configResolver,
  legacyAccountOwnerScopeRef: stableLocalOwnerRef,
});
```

That migration option is only for pre-ownerScope local records. New enrollment
always takes ownership from `StartEnrollmentInput.ownerScope`.

## Browser enrollment and direct HTTP

Mesh can enroll and use accounts without installing or starting a provider CLI.
The owner signs in on the provider site. Mesh stores credentials in its encrypted
keyring and sends requests directly to the selected provider over HTTPS.

| Account | Approval | What the keyring holds | Direct inference |
| --- | --- | --- | --- |
| AGY / Cloud Code | Browser OAuth with PKCE | Access and refresh grant, project | Cloud Code streaming API |
| Muse Code | Device login | Device grant and serving key | Meta Responses |
| Mistral Vibe | Browser PKCE with polling | Serving key issued by the Vibe exchange | Mistral Chat Completions |
| Claude | Authorized application PKCE with manual return | Renewable grant bound to the application and owner | Anthropic Messages |

**Claude requires a dedicated public OAuth client authorized by Anthropic for
`user:inference`, renewable grants and the manual callback
`https://platform.claude.com/oauth/code/callback`.** An ordinary
[Sign in with Claude](https://platform.claude.com/docs/en/manage-claude/oauth-apps/sign-in-with-claude-scopes-tokens-and-claims)
registration covers identity scopes only. A Claude.ai subscription alone does
not provide an application registration. The SDK rejects the native Claude Code
client ID and grants without inference access. No provider CLI, copied credentials,
client impersonation, alternate account or billable API-key fallback is used.
Access and billing depend on the provider's agreement for the application.
Live entitlement has not been verified.

Use the following Node SDK entry for Claude and Vibe. Supply an authenticated
owner, a stable directory and a persistent 32-byte key from the host's secret
store. The host UI displays the URL privately and reads the one-time return
without echo. Keep the URL, return value and key out of logs.

```ts
import { createDirectAccounts } from '@sentropic/llm-mesh/node';

const shared = { keyringDir, masterKey, ownerScope: authenticatedOwner };
const claude = createDirectAccounts({ ...shared, provider: 'claude-code', clientId });
const vibe = createDirectAccounts({ ...shared, provider: 'mistral-vibe' });

const account = await claude.enroll(async ({ url }) => {
  await ui.showConsentLink(url);
  return ui.readMasked('code#state');
});
const other = await vibe.enroll(async ({ url }) => {
  await ui.showConsentLink(url);
});

// After restart, reopen createDirectAccounts with the same settings and saved account IDs.
const messages = [{ role: 'user', content: 'Reply with OK.' }] as const;
const answer = await vibe.mesh(other.accountId).generate({ model: 'mistral:mistral-small-2603', messages });
for await (const event of await claude.mesh(account.accountId).stream({
  model: 'anthropic:claude-sonnet-5', messages, signal,
})) {
  if (event.type === 'content_delta') ui.append(event.data.delta);
}
```

Each bound mesh supports `generate` and `stream`. Calls on the same instance
share one renewal of an expired Claude grant. If another process renews it,
the next acquisition reloads the saved grant and preserves requests in flight.
The direct path sends `User-Agent: @sentropic/llm-mesh` and never retries a
failed inference.

A Claude Messages HTTP 401 expires the current access token in memory. The
next call on that instance attempts renewal, even if the local clock still
shows time left. A successful renewal lets that call proceed. A revoked grant
(`invalid_grant`) or a lost renewal response requires a new sign-in. Vibe keys
cannot be renewed, so a Vibe HTTP 401 immediately marks the account
`reauth_required`. A late 401 for an old token leaves its replacement intact.

The optional mesh executable calls the same SDK. Supply a 32-byte key encoded
as hex or base64 through the named environment variable. For Claude set
`SENTROPIC_CLAUDE_OAUTH_CLIENT_ID` to the application's public ID for all
three commands. Vibe needs no client ID.

```sh
set -- --provider claude-code --owner-scope "$OWNER" --keyring-dir "$KEYRING" --keyring-key-env MESH_KEY
llm-mesh-enroll enroll "$@"
llm-mesh-enroll list "$@"
llm-mesh-enroll probe "$@" --account "$ACCOUNT_ID"
```

On enrollment, open the displayed link in a local browser. For Claude,
return the one-time `code#state` at the hidden prompt within five minutes.
Vibe polls for consent. Save the returned `accountId`. The probe sends one
short prompt and prints a receipt without model text. It may renew an expired
Claude grant, so the keyring must be writable. Direct `list` shows the public ID
for the selected owner, provider and application. A grant that needs a new
sign-in also includes `"status":"reauth_required"`.

### Try Vibe from the packed archive

Start in a directory containing one trusted `sentropic-llm-mesh-*.tgz`.
To build it before publication, run
`make pack-llm-mesh PACK_DESTINATION=tmp/vibe-try ENV=test-llm-mesh-claude-direct`
at the repository root and enter `tmp/vibe-try`. Use a private terminal with
Node.js and tar. Open the displayed URL and approve the request with a
Vibe-enabled account. The probe uses the account's Vibe quota. This trial
discards the local key and keyring on exit. It does not revoke the provider grant.

```sh
(
  set +x
  set -eu
  umask 077
  trial=$(mktemp -d)
  trap 'rm -rf -- "$trial"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  tar -xzf ./sentropic-llm-mesh-*.tgz -C "$trial"
  cli="$trial/package/dist/node/cli/bin.js"
  OWNER="vibe-trial:$(id -u)"
  KEYRING="$trial/keyring"
  MESH_KEY=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
  export MESH_KEY
  set -- --provider mistral-vibe --owner-scope "$OWNER" --keyring-dir "$KEYRING" --keyring-key-env MESH_KEY
  ACCOUNT_ID=$(
    node "$cli" enroll "$@" | node --input-type=module -e '
      import { createInterface } from "node:readline"
      for await (const line of createInterface({ input: process.stdin })) {
        const { authorizationUrl, accountId } = JSON.parse(line)
        if (authorizationUrl) console.error(authorizationUrl)
        if (accountId) console.log(accountId)
      }'
  )
  test -n "$ACCOUNT_ID"
  node "$cli" list "$@"
  node "$cli" probe "$@" --account "$ACCOUNT_ID"
)
```

## Enrollment & probe CLI (`llm-mesh-enroll`)

The `llm-mesh-enroll` bin enrolls seat-billed device-flow accounts
(`muse-code` and `codex`, repeatable for N accounts), re-enrolls or creates
`cloud-code` seats (`--from-agy`, memory-only `--credential-stdin`, or
`--oauth-paste`), lists accounts read-only, and probes stored `muse-code` or
`cloud-code` accounts. It also supports browser enrollment, listing and direct
HTTP probes for `claude-code` and `mistral-vibe` as shown above.
For `muse-code`, `codex`, `claude-code` and `mistral-vibe`, `--keyring-key-env` is
mandatory (32 bytes as 64 hex chars or 44/43-char base64; passphrases
refused). For `cloud-code`, `--keyring-key-env` is optional when the
directory uses `.key`; the CLI refuses to create a `.key` next to existing
encrypted records that lack one. For Muse and Cloud Code, `probe` is strictly
read-only (works on `:ro` mounts without touching directory bytes,
mode, or mtime) and verifies the stored account provider (and, for
`cloud-code`, the inner account binding) before any token leaves the
keyring. For `cloud-code`, probe then sends the stored access token
as-is: it never refreshes it and never writes the keyring, so a 401
(exit 6) once past the stored token's `expiresAt` — the expiry the
enroll JSON line prints — means the access token is stale, not that
the enrollment failed. Run the probe promptly after enrolling, on the
fresh token, and leave renewal to the custodian refresh on acquire.
For `muse-code` probe, `--effort` is forwarded as
`reasoning: { effort }` on the Muse Responses wire (unsupported model/effort
pairs are refused before any I/O) and echoed, with the finish reason, in the
probe JSON line. stdout emits one JSON object per line; secrets and emails
are never printed by default.

```sh
export SENTROPIC_LLM_MESH_KEYRING_KEY  # owner-held 32-byte key (hex), set in the environment

# 1. Enroll one muse-code account (repeat with a new --label per account).
#    The owner approves each device login on accountscenter.meta.com.
llm-mesh-enroll enroll --provider muse-code \
  --keyring-dir ~/.sentropic/immo-detection-keyring \
  --owner-scope tenant-immo:signal-detection \
  --label "Immo Detection 1" \
  --keyring-key-env SENTROPIC_LLM_MESH_KEYRING_KEY

# 2. Probe the stored account (prints status, latency, effort, finish reason, usage).
llm-mesh-enroll probe --provider muse-code \
  --keyring-dir ~/.sentropic/immo-detection-keyring \
  --account <account-id-from-enroll> \
  --model muse-wonder-1.0 --effort low \
  --keyring-key-env SENTROPIC_LLM_MESH_KEYRING_KEY
```

### Re-enrolling a `cloud-code` seat (workstation vs headless PROD)

By default, `enroll --provider cloud-code` updates an **explicit existing**
`--account <id>` in place and refuses unknown, removed, foreign-owner,
external-seat, or other-provider accounts. Creating a new account requires the
explicit `--create-account --owner-scope <ref>` flags. It takes exactly one
credential source: `--from-agy`, `--credential-stdin`, or `--oauth-paste`.
Commits use one keyring compare-and-set (`:envelope`, `:public`, `:owner`
when created, and the account index together) so concurrent CLI enrollment
and `LocalAccountTransportService` custodian refresh never clobber each
other **when both sides run `@sentropic/llm-mesh` >= 0.38.11**. Against an
older custodian (plain writes, no CAS) that guarantee does not hold: serialize
with that deployment's own writer lock instead (for PROD immo,
`/keyring/runtime/.refresh.lock`, held by its keyring-import Job below).
Restart long-lived daemons after in-place re-enrollment so they reload
the new grant, and keep one active refresh holder per Google OAuth grant.
`--keyring-key-env` takes the environment variable **name**, never its value.
`llm-mesh-enroll list --keyring-dir <dir>` discovers account ids, statuses,
and owner scopes read-only (it never reads `:envelope`).

**Workstation (`--from-agy` via `/usr/bin/secret-tool`, or `--credential-stdin`)**:

`--from-agy` pins `secret-tool` to a same-uid `unix:path=` session bus
(`DBUS_SESSION_BUS_ADDRESS` or `$XDG_RUNTIME_DIR/bus`) and refuses remote or
`unixexec:` transports. Accepted limitation: `secret-tool lookup
service gemini username antigravity` is a libsecret subset match across
collections (first unlocked match wins; it may prompt to unlock a locked
collection) and the Secret Service owner on that same-uid bus is not
verified, so verify which Google identity `agy` is signed into before
re-enrolling an account in place. `--from-agy` also reuses the `agy`
grant itself, so `agy` and the mesh custodian become two refresh holders
of one grant and an `agy` logout or revocation kills the mesh account:
it is a workstation shortcut; prefer `--oauth-paste` for a dedicated
grant, as in the PROD procedure below. `--credential-stdin` reads bounded
(64 KiB) JSON under a 30 s deadline and accepts a Google token response
or a `CloudCodeEnrollmentProvider.complete()` result (non-token metadata
is discarded). Do not wrap an interactive producer under `flock` on a
workstation keyring; in PROD immo every keyring writer instead holds
`/keyring/runtime/.refresh.lock` (see below). Run the CLI without ambient
`GOOGLE_OAUTH_CLIENT_SECRET` / `GOOGLE_CLIENT_SECRET` in the environment:
either variable overrides the Cloud Code client secret in token calls.

```sh
# 1. Re-enroll an existing cloud-code account in place (reuses .key; requires
#    libsecret-tools at /usr/bin/secret-tool, or pipe JSON via --credential-stdin).
llm-mesh-enroll enroll --provider cloud-code --from-agy \
  --account <account-id> \
  --keyring-dir ~/.sentropic/llm-mesh-keyring

# 2. Strictly read-only live verification on mesh:gemini-4-hydrogen-low.
llm-mesh-enroll probe --provider cloud-code \
  --account <account-id> \
  --keyring-dir ~/.sentropic/llm-mesh-keyring \
  --model gemini-4-hydrogen --effort low
```

**Headless PROD immo (`/keyring/runtime`, no `agy`, no Secret Service)**:

> Every step below (P0, A1, A2, V1) is an owner-approved PROD act. Do not
> run any of them without explicit owner approval for that step. This
> procedure is written from the code and the `radar-immobilier` manifests;
> it was **not** executed end to end against PROD, so its first run is an
> owner-supervised validation, not a routine replay.

Never copy a workstation `agy` refresh token to PROD: two active refresh
holders on one Google grant risk mutual invalidation. Give PROD its **own**
Google OAuth grant, minted with `--oauth-paste` on an operator workstation
(browser only), then landed with the guarded keyring-import path that immo
already operates. In PROD immo, `/keyring/runtime` is a subdirectory of PVC
`radar-refresh-keyring` (ReadWriteOnce), mounted at `/keyring` only by the
`radar-refresh-pv` CronJob, the keyring-import Job and the requeue Jobs.
`deploy/radar-api` and `deploy/radar-immo-mcp` mount no keyring, set no
`SENTROPIC_LLM_MESH_KEYRING_DIR` and no `REFRESH_OWNER_SCOPE_REF`: do not
`kubectl exec` the enrollment into them, and do not restart them for an
enrollment (they run `:latest` with `imagePullPolicy: Always`, so a restart
rolls out the newest image for no keyring benefit). No keyring lock is held
during browser consent; the import Job alone holds
`/keyring/runtime/.refresh.lock` (with `.bootstrap.lock`) while it writes.
(`CloudCodeEnrollmentProvider` is also exported from
`@sentropic/llm-mesh/enrollment` for programmatic portal flows; its
`complete({ enrollmentId, code, state })` enforces session expiry and state.)

```sh
# P0. Prerequisites (once, owner-approved).
#  - Only for in-cluster use (NOT required for path A below): publish
#    @sentropic/llm-mesh@0.38.11, bump radar-immobilier api/package.json to
#      "@sentropic/llm-mesh-refresh": "npm:@sentropic/llm-mesh@0.38.11"
#    build and deploy. That upgrade is needed only for in-cluster
#    `list` / `probe --provider cloud-code` and for a CAS-aware
#    radar-refresh-pv custodian. Until that image is live, `list`,
#    `--oauth-paste` and `probe --provider cloud-code` do not exist
#    in the PROD image (it carries llm-mesh 0.38.4 for the refresh alias)
#    and the radar-refresh-pv custodian is not CAS-aware, so
#    .refresh.lock is the only serialization guard. In pods, call the
#    bin by absolute path /workspace/node_modules/.bin/llm-mesh-enroll
#    (containers run in /workspace/api, while node_modules sits at
#    /workspace) and check its help lists `--oauth-paste`, `list` and
#    `probe --provider cloud-code`.
#  - Required for path A: note the immutable image digest
#    ghcr.io/rhanka/radar-api@sha256:<digest> of the deployed image
#    (A2), keep the workstation llm-mesh-enroll at >= 0.38.11 (A1),
#    and export the PROD kubeconfig (A2, V1): guard-prod requires
#    KUBECONFIG to name an existing file for the radar-immobilier
#    namespace.
export KUBECONFIG=<path-to-prod-kubeconfig>

# A1. Mint the dedicated PROD grant on an operator workstation (owner-approved).
umask 077
SRC="$(mktemp -d)" # 0700, outside any git work tree
install -m 0600 <owner-held-copy-of-the-runtime-.key> "$SRC/.key"
# The import Job byte-compares this .key with the runtime one, and $SRC
# must hold no other account: the import refuses unless exactly one
# cloud-code account with the runtime owner scope is found. Take that
# owner scope verbatim from the PROD secret radar-refresh-runtime key
# REFRESH_OWNER_SCOPE_REF (as held by the owner); never guess it.
# `cat |` gives the CLI the non-TTY stdin --oauth-paste requires.
cat | env -u GOOGLE_OAUTH_CLIENT_SECRET -u GOOGLE_CLIENT_SECRET \
  llm-mesh-enroll enroll --provider cloud-code --oauth-paste \
  --create-account --owner-scope '<exact REFRESH_OWNER_SCOPE_REF value>' \
  --keyring-dir "$SRC"
# Open the printed authorizationUrl as the PROD Google seat owner,
# consent, then paste the full callback line
# http://127.0.0.1:1/oauth/callback?state=...&code=... and press Enter
# (the reader returns at that newline; Ctrl-D then closes `cat`).
# Consent must complete within the 5-minute paste deadline. Record the
# new accountId from the final JSON line printed by the enroll.
llm-mesh-enroll probe --provider cloud-code --account <new-id> \
  --keyring-dir "$SRC" --model gemini-4-hydrogen --effort low
# Read-only live check before landing, on the fresh token; expect "status":"ok".
```

```sh
# A2. Land the minted account with the existing guarded import, run from
# the radar-immobilier checkout (owner-approved; KUBECONFIG from P0).
# run-keyring-import-prod enforces guard-prod and PROD_CONFIRM, refuses
# while a radar-refresh-pv pod is active, and always deletes the Job,
# its Secret and its ConfigMap and shreds the local render afterwards.
# The import Job holds /keyring/runtime/.refresh.lock (and
# .bootstrap.lock) for the write, byte-compares the .key, and replaces
# the runtime cloud-code account(s) of the same owner scope with the
# minted one; accounts of other transports are left untouched.
RENDER="$(mktemp -d)/keyring-import.yaml" # created by the make target
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk import-keyring-account-prod \
  IMPORT_TRANSPORT=cloud-code \
  IMPORT_IMAGE_REF=ghcr.io/rhanka/radar-api@sha256:<digest> \
  IMPORT_SOURCE_DIR="$SRC" IMPORT_RENDER_OUT="$RENDER" ENV=prod
make -f deploy/k8s/refresh-cronjobs/refresh-018.mk run-keyring-import-prod \
  IMPORT_RENDER_OUT="$RENDER" PROD_CONFIRM=1 ENV=prod
# Only after the import reports success, destroy the workstation copy:
shred -u "$SRC"/*.json "$SRC/.key" && rmdir "$SRC"

# V1. Verify without starting any PROD pod (owner-approved, read-only).
# V1.1 A2 prints the import Job log; its JSON line reads
#   {"status":"imported","transport":"cloud-code","account":"acct-<10 hex>","replaced":[...],"accounts":<N>}
# The pseudonym is the first 10 hex chars of sha256(accountId):
printf '%s' '<new-id>' | sha256sum | cut -c1-10   # must equal the 10 hex chars after "acct-"
# "replaced" lists the previous cloud-code account(s) of this owner scope ([] on a first import).
# V1.2 No import residue (expected output: empty), then remove the empty render directory:
kubectl --kubeconfig "$KUBECONFIG" -n radar-immobilier get job/radar-refresh-keyring-account-import \
  secret/radar-refresh-keyring-account-import \
  configmap/radar-refresh-keyring-import-script --ignore-not-found
rmdir "$(dirname "$RENDER")"
# V1.3 Observe the next scheduled radar-refresh-pv pass (logs or refresh/018/sweep/latest.json,
# radar-immobilier docs/operator/prod-keyring-import.md Step 4): the gemini route served by
# cloud-code resolves without no-route and the new account does not turn reauth_required.
# V1.4 Append the mandatory entry to radar-immobilier docs/operator/manual-operations-log.md
# (template: docs/operator/prod-keyring-import.md:122-143) with the owner GO reference.
# Do NOT restart deploy/radar-api or deploy/radar-immo-mcp: they mount no keyring.
```

An in-cluster `list` / `probe`, if still wanted, belongs in
`radar-immobilier` as a guarded make target next to
`run-keyring-import-prod`: pinned digest; the
`deploy/k8s/refresh-cronjobs/keyring-import/job.yaml` security
context; no secret env; `kubectl run --rm -i` (no `-t`) or
`activeDeadlineSeconds` <= 300; refusal while any keyring-PVC pod
(`radar-refresh-pv`, `radar-refresh-requeue-abandoned`, import) is
active or a slot is less than 15 minutes away; mode normalization
under `.bootstrap.lock`; and the probe only before the A1 `expiresAt`
or after a pass has refreshed the account. Any such in-cluster run
is likewise an owner-approved PROD act.

A probe 402 means `billing_not_configured` on the non-seat `muse.ts`
direct-key path: re-enroll a seat account with the device flow above.
Exit codes: 0 ok, 2 usage, 3 enrollment failed, 4 account not found,
5 keyring key, 6 probe failed, 7 billing not configured.

## Claude subscription enrollment (LOT 1)

The facade supports browser PKCE enrollment and renewable Claude CLI credential
import, durable ordinary seats, and refresh on acquire. Hosts without a qualified
official CLI runner remain **enrollment only**, execution **`not-covered`**.
The LOT 2 bridge below provides the host injection seam.

```ts
import { createLlmMeshFacade } from '@sentropic/llm-mesh/facade';
import type { EnrollmentCompletion } from '@sentropic/llm-mesh/enrollment';

const facade = createLlmMeshFacade({
  mode: 'cli',
  configResolver: { async resolveConfig() { return {}; } },
});
const session = await facade.enroll('claude-code', {
  configRef: 'claude-code', mode: 'cli', redirectUri: '', ownerScope: verifiedOwner,
});
// A trusted local component opens session.url and captures <code>#<state>.
// Capability-check optional methods when supporting older mesh versions.
if (!facade.completeClaudeEnrollment) throw new Error('Claude enrollment unavailable');
const completion: EnrollmentCompletion = await facade.completeClaudeEnrollment(
  session.enrollmentId, maskedCodeInput, verifiedOwner,
);
```

The authenticated host supplies the owner. Code/credential inputs and the
authorization URL stay inside trusted local UI/provider/storage components:
never put them in agent or MCP arguments, shell text, argv, environment variables,
logs, traces, snapshots, history, clipboard diagnostics or exception receipts.
Completion/list results contain only public account references and labels. A
browser session expires after 15 minutes; each completion is one-use, with strict
state, cancellation and a 30-second token-request deadline. Failed/ambiguous
exchanges require a fresh enrollment; codes are never retried automatically.

`{}` selects the provisional A2 profile `claude-code-oauth-2.1.296-v1`, sourced from
the [official 2.1.296 package](https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.296) and
live-validated on 2026-10-10 (authorize endpoint `claude.com/cai`, `user:plugins` scope, 32-byte
nonce states).
Current provider acceptance remains unverified. Nonempty resolver results must be
complete profiles: `id`, `authorizationUrl`, `tokenUrl`, `clientId`, `redirectUri`,
`authorizationScopes`, `refreshScopes`, `requiredScopes`, `source`. URLs use HTTPS;
required scopes include `user:inference` and must occur in authorization/refresh
scopes. IDs are immutable; the bundled ID cannot be redefined. Redirect input must
be empty or exactly the configured manual callback. No client secret is required.
Custom refresh resolves the stored ID and requires an exact version match; keep
old profiles available while grants exist. Bundled refresh bypasses the host
resolver. Unknown IDs and legacy `v1.0.0` require reauthentication before HTTP.

For sessionless paste, the trusted component calls the optional
`facade.completeClaudeCredentialImport(maskedCredentialJson, verifiedOwner)`.
Accept either the full JSON document containing `claudeAiOauth` or that inner
object: `accessToken`, `refreshToken`, `expiresAt` (epoch milliseconds), `scopes`.
The limit is 64 KiB in UTF-8. Access-only strings/setup tokens are refused; missing
refresh material, blank/CR/LF tokens, invalid expiry or incompatible scopes fail.
Unknown fields and descriptive identity data are discarded; labels use opaque
random account IDs. Valid past expiry is accepted offline and refreshed on first
acquire. Import uses the host's `claude-code` profile, never a profile in the paste.

CLI mode defaults to an encrypted file keyring. Portal mode defaults to memory;
provide a durable keyring with atomic owner claims for restart persistence.
Both paths save the envelope, public record and index before local eligibility.
Refresh stays single-flight through validation, save and publication. Local storage
or preparation outages before a provider request are retryable; terminal errors or
failures after a request may have been sent require reauthentication. Scope metadata
records the actual validated grant scopes.
One grant means one mesh account and one refresh holder. Imports with a refresh
token already stored for a Claude account of the same owner are refused with
"This Claude credential is already enrolled"; comparisons stay in process.
Use one credential-owning service per grant. Before importing, disable/logout the
source CLI and record transfer evidence; copying a file does not transfer refresh
ownership or create a new provider device. Local removal does not prove provider
revocation. Custody-managed access projections belong to the separate custody host,
not this ordinary local enrollment/refresh path.

### Terms of use

This tool demonstrates feasibility. **Owner decision:** “each user assumes”
responsibility for compliance and the risks of account suspension or refused calls.
This is the owner's allocation of responsibility, not Anthropic permission.

Established distinctions, **verified (source, 2026-09-26)** in
[Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md):

| Account | Publicly established | Unverified for this mesh deployment |
| --- | --- | --- |
| Individual Pro/Max | [Consumer Terms](https://www.anthropic.com/legal/consumer-terms); ordinary native-app OAuth use; advertised limits assume ordinary individual Claude Code/Agent SDK use. Developers may not route requests through Free/Pro/Max credentials on users' behalf. General third-party Claude.ai login restrictions are stated generally; developers “may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow”. | Applicability of these restrictions to this user-enrolled arrangement is unverified. |
| Organization Team/Enterprise | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms); ordinary native-app OAuth use. General third-party Claude.ai login and credential/session-token collection, storage and intermediation restrictions are stated generally; sign-in to a Claude account must complete through Anthropic's own flow. | Applicability of these restrictions to this user-enrolled arrangement is unverified, as are organization-specific agreements/exceptions; the individual-plan routing sentence establishes no organizational exemption. |
| API key / [Console](https://platform.claude.com/) | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms); recommended developer authentication. Customer-managed keys for authorized users are permitted subject to billing to the key owner and the stated no-resale/intermediation conditions. | Compliance of the actual deployment; API-key guidance does not authorize subscription-token substitution. |

The credential and sign-in restrictions are stated generally for all subscription
plans. They are relevant to credential-paste enrollment (M4) and mesh storage of
grants; user enrollment and the owner's decision do not establish an exception.

**Verified (source):** the same page permits hosting the unmodified official binary
under stated conditions: Commercial Terms, no built-in auth method restricted,
end-user authentication/direct billing, and no paying/reselling/intermediating their
usage. It preserves end users' own subscription sign-in to that binary.
**Unverified:** whether mesh credential projection and runner restrictions meet
those conditions; executing the official binary alone does not establish permission
to enroll, store or intermediate subscription credentials.

## Claude official CLI execution (LOT 2 mesh bridge)

`ClaudeCodeRuntimeClient` implements the Anthropic client slot and accepts a
host-provided `ClaudeCodeCliRunner`. The host executes the unmodified official
`claude` subprocess; llm-mesh imports no process API and provides no runner,
Messages transport, client headers, runtime refresh or automatic retry.

```ts
import { ClaudeCodeRuntimeClient, createDefaultProviderAdapters } from '@sentropic/llm-mesh';
import type { AnthropicAdapterClient, ClaudeCodeCliRunner, ClaudeCodeCliCapabilities } from '@sentropic/llm-mesh';

// Trusted host supplies these after qualifying the exact CLI and isolated runner.
declare const runner: ClaudeCodeCliRunner;
declare const capabilities: ClaudeCodeCliCapabilities;
declare const directAnthropicClient: AnthropicAdapterClient;
const adapters = createDefaultProviderAdapters({
  anthropic: new ClaudeCodeRuntimeClient({ runner, capabilities, fallback: directAnthropicClient }),
});
```

Only `account-transport` with provider `claude-code`, and `claude-code-account`,
reach the runner. Other auth delegates to the supplied direct client, or is
refused when no fallback exists. Conflicting request auth is removed; the selected
auth remains in the context. Unresolved auth callbacks without a trusted context
are refused. A seat failure never falls
back to metered API authentication. The in-process input contains only access
token, finite unexpired epoch-millisecond expiry and the actual grant scopes,
the projected request, and an abort signal. Ordinary scopes come from
`material.metadata.scopes`; access-only custody uses trusted
`material.descriptor.metadata.scopes`, filling absent scopes from trusted resolution
`descriptor.metadata.scopes`; explicit invalid scopes are never replaced.
No refresh token, headers, account metadata or request auth reaches the runner.

The versioned capability profile requires `cliVersion`, `source` and
`qualificationRef` for protocol `claude-code-stream-json-v1`. These references are
trusted host attestations, not verification by mesh. Default request support is
an explicit `modelId` and one user text message. Only this baseline is expected to
qualify with the official CLI; `history` and `tools` are expected **`not-covered`**
unless M3 proves otherwise, with separate source/qualification references.
**Verified (source):** the [SDK input contract](https://platform.claude.com/docs/en/agent-sdk/typescript)
uses `SDKUserMessage` streams. “All CLI stream-json input is user-only” remains
**unverified**: the inspected official 2.1.80 parser also accepts assistant/system
records (spec A7). Neither fact proves history or mesh-owned tool continuation.
The tool subset accepts JSON function
schemas, complete call IDs/arguments and matching string results; it rejects
incomplete histories and unsupported extras. System/developer prompts, media,
reasoning, sampling/token limits, structured output, forced/parallel tools and
provider overrides are refused before running. Callers using `createLlmMesh` may
use its model-selection contract; mesh resolves it to `modelId` and removes `model`
before delegation. Direct runtime-client calls must supply `modelId` and omit
`model`; this client does not resolve aliases or choose a default model.

The host must prove isolated credential/config files, environment allowlisting,
tool/hook/MCP confinement, bounded parsing, cross-process serialization,
descendant reaping/cleanup and zero child refresh. Abort and consumer early-close
signal cancellation; the trusted host owns process termination. A final runner
result must certify successful cleanup, followed by EOF.

Production must enforce default-deny egress for the runner's **whole process tree**
using a network namespace or equivalent: allow only qualified inference origins,
block the OAuth token endpoint and all alternate destinations, and prevent bypass
by descendants, proxies, direct IPs or inherited host access. Shared inference/token
origins require enforceable endpoint separation or refusal. The M5 probe is a
regression check, not this enforcement. Its fixture CA/DNS overrides and fake token
endpoint are test-only; production denies those overrides and token egress.

The host prefers verified tmpfs (e.g. `$XDG_RUNTIME_DIR`); otherwise it uses a
dedicated 0700 directory, with exclusive 0600 files, `O_EXCL | O_NOFOLLOW` and
`lstat` checks. SIGKILL/crash can bypass cleanup and leave an access-only file.
A supervisor reaps descendants; orphan sweeps run at the next runner start **and
host boot**, using lock/PID/start/boot identity and a configured staleness threshold
(default five minutes, with retry for younger orphans). Live or ambiguous owners
prevent deletion. Sweeps delete within the dedicated root without following
symlinks or reading credential contents; tmpfs/deletion do not guarantee erasure
from swap, dumps or storage.

The projection contains the **real expiry**, never a refresh token. Writing an
earlier timestamp cannot shorten provider validity. The host can refuse remaining
TTL above `maxRemainingTtlMs` or below its run deadline. Running immediately after
refresh improves freshness but usually maximizes remaining TTL and does not reduce
exposure; it may conflict with that maximum. Cleanup cannot revoke a stolen token.
These host requirements are **unverified implementations** until qualified in h2a.
The precise contract,
proposed h2a tests and fake-credential M5 counting probe are in
[`spec/SPEC_EVOL_LLM_MESH_CLAUDE_SEAT.md`](../../spec/SPEC_EVOL_LLM_MESH_CLAUDE_SEAT.md).
No real CLI qualification is claimed by the mesh fake-runner tests. Until the
host supplies a qualified runner, seats remain **enrollment only** and execution
is **`not-covered`**. The Terms of use and suspension/refused-call risks above
apply equally when the official CLI executes requests.

## Direct Mistral account

The administrative facade's `importDirectApiKey('mistral-key', key, ownerScope)`
enrolls an owner-scoped Mistral API account. Re-enter the key to replace its
credential. The existing keyring seals the key, and the public account record
contains the transport and status. A trusted local gateway host can expose
import on its authenticated Unix socket. Launch routing contracts select
`mistral-key` explicitly for exact models on the Mistral API.

## Route quote

`quoteRoute(input, { council, profiles })` (or `routePlanner.quote(input)`)
returns side-effect-free candidate and usage bounds for budget admission. It is
synchronous, reads no clock (`now` is an input), performs no I/O and never calls
the account directory. The quote lists every model any plan could select for
the request (aliases, fallbacks and fresh council equivalents, filtered by
required capabilities but not by accounts or health), at most
`MAX_ROUTE_QUOTE_CANDIDATES` (16), with the policy attempt cap (1..8) and a
per-attempt allowance derived from the caller ceiling. Output allowance is
bounded by a model's `maxOutputTokens`; input above a declared context window
is refused. Candidates that may run on the Codex transport carry
`outputCeilingEnforced: false` because that wire cannot send an output limit.
Errors are `RouteQuoteError` codes `unknown-model`, `capabilities-unmet`,
`invalid-ceiling` and `too-many-candidates`. Mesh never reads prices or
budgets.

Pass the quote to `plan({ ..., quote })`: the plan keeps only quoted targets,
caps attempts at `quote.maxAttempts`, and throws `RoutePlanError` code
`quote-mismatch` when the quote reference, council or policy revision differs,
or when no planned route is covered by the quote. A pinned plan evaluates
council freshness at `quote.quotedAt` (the quote's `now`), shares its target
resolution with `quoteRoute`, and ignores a sticky affinity whose target the
quote does not cover. `requiredCapabilities` order does not affect `quoteRef`.

## Cloud Code OAuth client rotation

The embedded Antigravity OAuth client credential is distributable client configuration, not a
user access or refresh token. Source and npm artifacts are built from the same checked-in value.

Rotate it from a protected `0600` file, then bump the package version in the same pull request:

```sh
make rotate-llm-mesh-cloud-code-oauth \
  CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE=/absolute/path/to/client-secret
```

Recovery from an official Antigravity binary is fail-closed and requires both the pinned binary
checksum and the expected credential fingerprint:

```sh
make rotate-llm-mesh-cloud-code-oauth-from-agy \
  AGY_BINARY=/absolute/path/to/antigravity \
  AGY_BINARY_SHA256=<verified-binary-sha256> \
  CLOUD_CODE_OAUTH_EXPECTED_SHA256=<approved-credential-sha256>
```

Update the GitHub Actions secret `LLM_MESH_CLOUD_CODE_OAUTH_CLIENT_SECRET` before merging. The
main-branch publish job rebuilds the package, compares source and `dist` to that protected
reference, rejects credential fragments outside the intended module (including source maps), and
only then publishes through npm OIDC provenance. The workflow never writes the value to logs.

Published versions are immutable. Keep the previous and replacement clients valid for an agreed
grace period, or explicitly accept that revocation breaks enrollment for older package versions.

## CI seat envelope (L0a, synthetic)

`SeatBundleV1` (`src/enrollment/seat-bundle.ts`, re-exported from
`@sentropic/llm-mesh/node`) is the frozen five-CLI seat envelope shared by the
central custody store, h2a native tests and mesh import. It carries identity,
`cli` provenance, custodian/consumer authority, lifecycle epoch/generation and
refresh-less consumer projections; validation rejects oversize bundles,
owner/client mismatches, unknown fields, hidden refresh material, channel
authority escalation and lineage conflicts. Package enrollment keeps existing identifiers: agy enrolls as
`cloud-code`; the application receiver maps agy to `antigravity` transport,
`cloudcode-pa` target and `productAccountSource: antigravity`, and refuses the
`gemini` route. Native profile variants stay unverified until observed; see
`spec/SPEC_EVOL_CI_SEATS.md` and `tests/enrollment/seat-bundle.test.ts`.

## Generic Decision Capability

### Gemini Decisions (explicit evaluator opt-in)

The host subpath also exports `createGeminiDecisionsAdapter`,
`createGeminiDecisionsTransport`, `geminiDecisionsDescriptor` and `geminiDecisionsPrice`.
Register this adapter separately and allowlist its exact evaluator reference;
ordinary Gemini chat adapters never acquire this capability. Credentials must use
the host's `environment-token` source named `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
Only developer API keys are supported; consumer OAuth and agy/Antigravity logins
must never be used.
Google AI Studio is outside Canada and does not guarantee Canadian residency.
Enable this evaluator only where its data processing is explicitly permitted;
it is never a default evaluator or a fallback.

The [official REST reference](https://aistudio.google.com/docs/decisions-api#request)
documents `POST https://generativelanguage.googleapis.com/v1beta/decisions`,
`gemini-decision-1`, an `input` string/content block and a named `questions` map.
This adapter serializes the existing mesh `inputs` as JSON text and sends one
`verdict` question per `DecisionRequest`. Native media blocks and batching up to
1,000 questions are not exposed by this single-decision contract. Binary, choice
and graded criteria map to `noul`, `choice` and `score`; binary criteria use
`true_description`/`false_description`. The existing mesh rubric limit is 10 levels.
The provider supports a 262,144-token context; local JSON/byte admission limits
remain smaller. Explanations and provider-generated decisions are unsupported.

Binary results preserve P(true); the provider's confidence is validated against
`max(P(true), 1-P(true))` before projection into the existing score-only binary
contract. Choice and rubric results retain provider confidence and distributions;
rubric scores must equal the probability-weighted level index. Calibration claims
come from the provider; calibration on application traffic remains unqualified.
Usage maps `total_input_tokens`, `total_output_tokens` and modality counts. Pricing
is $0.10 per million input tokens and $0 output, billed through the host price row.
The transport makes one attempt, bounds response bytes, respects cancellation and
deadlines, refuses redirects and sanitizes errors without exposing provider bodies.

The shipped descriptor remains **unqualified**, matching the existing native
decision qualification policy. The documented response has no served model ID;
the adapter never substitutes the requested ID as evidence. Without independently
qualified served identity, the host returns `SERVED_IDENTITY_MISMATCH` and keeps
liability pending. Synthetic routing tests supply explicit identity evidence;
they do not qualify live service behavior. No live calls run in CI.

Sources: [launch announcement](https://blog.google/innovation-and-ai/technology/developers-tools/gemini-decisions-api/),
[question types and confidence](https://aistudio.google.com/docs/decisions-api#question-types).

`@sentropic/llm-mesh` provides strict decision evaluation contracts, portable client execution, and native JEV/OpenAI Decisions adapters via three distinct export subpaths:

- `@sentropic/llm-mesh/decision`: Consumer contracts (`EvaluatorRef`, `DecisionRequest`, `DecisionResult`, `DecisionVerdict`, `DecisionReceipt`) and portable remote client (`createRemoteDecisionClient`).
- `@sentropic/llm-mesh/decision/host`: Trusted host factory (`createDecisionService`), JEV adapter (`createJevAdapter`), and dedicated OpenAI Decisions adapter/transport (`createOpenAiDecisionsAdapter`, `createOpenAiDecisionsTransport`).
- `@sentropic/llm-mesh/transport/jev`: Deterministic JEV transport (`createJevTransport`).

### Consumer usage

```ts
import { createRemoteDecisionClient } from '@sentropic/llm-mesh/decision';

const client = createRemoteDecisionClient({
  baseUrl: 'https://llm.sent-tech.ca',
  authToken: 'secret-bearer-token',
  validationContext: (snapshot) => ({
    evaluator: { ...snapshot.evaluator },
    validationProfile: { profile: 'native-distribution-v1', version: 'v1' },
    acceptedServedModelIds: ['synthetic-served-model'],
    semantics: { nativeDecision: false,
      score: { meaning: 'probability-true', min: 0, max: 1 },
      confidence: null, rationale: 'forbidden' },
    definitionDigest: 'a'.repeat(64),
  }),
  // Client timeout defaults to server deadline + 1 000 ms margin (11 000 ms default).
  // Optional: timeoutMs can be provided to bound client wait below server deadline + margin.
});

const result = await client.decide({
  schemaVersion: 1,
  evaluator: { providerId: 'typesafe', evaluatorId: 'jev-1.13.0', revision: 'syn-v1' },
  inputs: { output: 'Candidate completion', state: null },
  criterion: { kind: 'binary', instructions: 'Verify output correctness' },
  decision: { kind: 'threshold', field: 'score', op: 'gte', value: 0.5 },
  correlationId: 'corr-decision-100',
  policy: { timeoutMs: 10_000 }, // Server deadline: 10 000 ms (client waits 11 000 ms with margin)
});
```

### Host usage

```ts
import { createDecisionService, createJevAdapter, jevDescriptor } from '@sentropic/llm-mesh/decision/host';
import { createJevTransport } from '@sentropic/llm-mesh/transport/jev';
import { createProviderRegistry } from '@sentropic/llm-mesh';

const adapter = createJevAdapter({
  descriptor: jevDescriptor,
  transport: createJevTransport({ fetch: globalThis.fetch }),
});
const service = createDecisionService({
  registry: createProviderRegistry([adapter]),
  resolveEvaluator,
  evaluatorAllowlist: [{ providerId: 'typesafe', evaluatorId: 'jev-1.13.0', revision: 'syn-v1' }],
  resolvePrice,
  authorize,
  budget,
  receipts,
  resolveAuth,
  clock,
});
```

### Qualification and production readiness

The default execution profile is production. The host supplies immutable `readiness` evidence
(`contractConformance`, `transportAccessible`, an exact operating `policy`, and recorded
`assessments`). Missing criterion calibration refuses admission before credentials or budget.
`discoverDecisionEvaluator` reports identity, billing, protocol price, transport and calibration
independently. `productionReady` exists only for a specific request/policy; evaluator discovery
lists qualified scopes. A passing rubric never qualifies new arbitrary instructions.

An explicitly published `executionProfile: 'qualification'` candidate remains experimental,
even with provisional expected served IDs. It requires the same explicit profile on
`createDecisionService` host options; production refuses it. It still needs qualified financial bounds, host
credentials and one-attempt admission. Success uses `kind: 'experimental-verdict'`; results and
receipts carry `experimental: true`, and served evaluator IDs carry `provisional: true`.
Production consumer validation rejects these envelopes and receipts, including errors.
Deterministic assessments are cached per service and exact scope; price remains a live gate.

The host exports `decisionExecutionDigest`, `decisionQualificationScope` and
`assessDecisionCalibration` for reproducible offline records. Fixtures cannot qualify semantic
calibration. See [the assessment contract and L6 requirements](../../spec/decision/v4l5-qualification.md).

### Native OpenAI Decisions

The host subpath exports `openAiDecisionsDescriptor` and the published standard/no-cache rate projection `openAiDecisionsPrice`.
Register `createOpenAiDecisionsAdapter({ transport: createOpenAiDecisionsTransport({ fetch: globalThis.fetch }) })`
in a dedicated Decision provider registry and explicitly allowlist its exact evaluator reference. Resolve credentials
from host-owned `OPENAI_API_KEY` and pricing from `control.model_pricing`; ordinary chat composition is unchanged.
Consumers keep using `createRemoteDecisionClient` with a trusted `native-distribution-v1` context for that revision.

The adapter sends one named predicate, choice or score question to `/v1/decisions`. It disables implicit caching,
uses the separate $0.10/M uncached-input tariff with no output charge, and rejects a Responses price row.
Refusals remain typed errors with independently validated usage; no retry, prompted fallback or CLI route is added.
JEV stays pinned to 1.13.0 and accepts its documented answer discriminator with closed key validation.

Both built-in candidates remain unqualified with empty accepted served-model sets. Fixtures establish protocol
conformance only. Identity stability, account access, billing bounds and criterion-specific calibration require
the separately approved V4-L5/L6 work. See the [JEV](../../spec/decision/jev-v4l3-candidate.md) and
[OpenAI Decisions](../../spec/decision/openai-v4l3-candidate.md) candidate packets for dated evidence and gaps.

### Deadline & Failure Semantics

- **Deadline margin**: The client waits server deadline + 1 000 ms grace margin (11 000 ms default, 61 000 ms cap) whenever client `options.timeoutMs` is omitted or ≥ server timeout + 1 000 ms, so that the server's own timeout receipt reaches the client before client-side abort. Providing `options.timeoutMs` bounds the client timeout via `Math.min(options.timeoutMs, serverTimeout + 1 000)`.
- **Phase-aware errors**: `preflight`, `admission`, `dispatch`, `settlement`. Settlement and post-result timeouts have `retryable: false`.
- **Advisory retry hints**: Bounded strictly to a 60-second ceiling.
- **Normalization & security**: Unsafe JSON keys (`__proto__`, `constructor`, `prototype`) are rejected. MicroUsd prices use integer strings. Null candidate output/state is accepted; absent/undefined is refused.

### Migration from judge names

V4-L2 renames the capability to Sentropic Decision with no legacy alias. Update imports and call sites together; the wire contract (`schemaVersion: 1`) is unchanged.

| Before | After |
|---|---|
| `@sentropic/llm-mesh/judge` | `@sentropic/llm-mesh/decision` |
| `@sentropic/llm-mesh/judge/host` | `@sentropic/llm-mesh/decision/host` |
| `createRemoteJudgeClient` | `createRemoteDecisionClient` |
| `client.judge(request)` | `client.decide(request)` |
| `adapter.judge(request, context)` | `adapter.decision(request, context)` |
| `judgeRequest`, `JudgeResult`, `JudgeClient` | `decisionRequest`, `DecisionResult`, `DecisionClient` |
| `isJudgeOnlyProvider` (api) | `isDecisionOnlyProvider` |

```ts
import { createRemoteDecisionClient } from '@sentropic/llm-mesh/decision';
import type { DecisionRequest, DecisionResult } from '@sentropic/llm-mesh/decision';
```

Callers must pass the explicit trusted context: `validationContext` is required on `createRemoteDecisionClient` so revision-specific validation facts bind the transmitted snapshot; omitted resolvers refuse client-local with zero header/credential resolution. Registered criteria require a trusted resolution; without one they fail closed. The host requires an explicit `evaluatorAllowlist`; absent or unlisted evaluators refuse before credentials or dispatch.
