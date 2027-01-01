# Changelog

## 0.38.27

- Read Mistral array content blocks (`thinking` and `text`), emit thinking deltas as `reasoning_delta`,
  keep provider `stop` when text is empty, and serialize empty filtered assistant content as `""`.

## 0.38.26

- Mistral sign-in requests have a time limit and refuse redirects. The expiry date of a key is kept.
- A directly enrolled account can be removed by its owner.

## 0.38.25

- The new `./speech/voice` entry holds the engines that a page can open. The first one is the
  voice of the device, now in the speech catalogue: no text leaves it, and nothing is paid.

## 0.38.24

- Support owner-scoped direct Mistral API key enrollment and exact-model routing for stp.

## 0.38.23

- Count the cached prompt of a Claude Code run in the input tokens, as on the
  direct path. Only the new part was counted: a real run reported 5 tokens
  instead of 4,080.
- Add Claude Opus 5.6 and Claude Sonnet 5.6 to the model catalogue.

## 0.38.22

- Add browser PKCE enrollment and renewal for applications authorized by
  Anthropic for direct inference. All provider requests use HTTP.
- Add `createDirectAccounts` for Claude and Mistral Vibe to the Node entry
  and `ClaudeDirectRuntimeClient` to the core SDK. Messages generation,
  streaming and tool use go directly to Anthropic. The CLI probe returns
  a usage receipt and omits model output.
- The publication started on 28 December 2026 was interrupted; this version
  is published together with cluster-mesh 0.55.10.

## 0.38.21

- Relicense the package under Apache-2.0 and include the release notice.

## Unreleased

- 0.38.20: Add Gemini 4 Helium (`gemini-4-helium`, label `Gemini 4 Helium`) on provider `gemini` for both the direct Gemini API (`createLlmMesh` + `GeminiAdapter`, matching Google's `models/gemini-4-helium`) and the `cloud-code` transport (owner requests 2026-12-19). Cloud Code `fetchAvailableModels` announces the effort-suffixed wire ids `gemini-helium-low`, `-medium`, `-high`, `-xhigh` (agy display name `Gemini Helium (Medium)` for the medium tier) with `maxTokens: 1048576` and `maxOutputTokens: 262144`, used here as `contextWindowTokens` / `maxOutputTokens`; pricing is left unset because no verified price source exists in this repository. `gemini-helium` stays a routing alias of `gemini-4-helium` in `routing-targets.ts` (effort suffixes remain routing controls) and the Cloud Code wire base id inside `CloudCodeRuntimeClient`. `supportedEfforts` is `['low', 'medium', 'high', 'xhigh']`, and `gemini-helium` joins `CLOUD_CODE_XHIGH_MODEL_IDS`, so `xhigh` and `max` go to `-xhigh` on the wire like Neon and Hydrogen for both `gemini-4-helium` and `gemini-helium`. The canonical id is added to both provider registries, the verified Cloud Code model list of `LocalAccountTransportService`, and the model-equivalence council exclusions (regenerated digest). Gemini 4 Hydrogen stays in the catalog, Mistral 5 Nano (`0.38.19`) is untouched, and no `claude-*` alias row is repointed: the Sonnet 5.5 and Haiku 5.5 cloud slots still serve `gemini-4-hydrogen`.
- 0.38.19: Add Mistral 5 Flash (`mistral-5-flash`) and Mistral 5 Nano (`mistral-5-nano`) as catalog profiles on provider `mistral` (owner request 2026-12-18; ids listed by api.mistral.ai/v1/models per operator check), with faithful `mistral-vibe` account-transport routes in `DEFAULT_TARGET_MAPPINGS` and the dated aliases `mistral-5-0-flash` / `mistral-5-0-nano`, which dereference to the canonical ids in `normalizeExactModelId` with or without an effort suffix. Both profiles follow the small-tier `mistral-small-2603` pattern (reasoning tier `standard`, chat hint); no model card is verified, so vision, `contextWindowTokens`, `maxOutputTokens`, the `supportedEfforts` ladder and pricing stay unknown (omitted, never guessed). Both ids are excluded from the model-equivalence council (regenerated digest). Version provisional: final number set at merge time after the queued 0.38.19/0.38.20 PRs are ordered.
- 0.38.18: Add GPT-6.3-Astra (`gpt-6.3-astra`, label `GPT-6.3-Astra`) as a directly requestable model id: catalog profile, both provider registries, the faithful `openai`/`codex` target, and the equivalence-council exclusion. The profile mirrors `gpt-6.2-astra` field by field and declares no context window, max output, or effort ladder because the repository holds no primary 6.3 vendor evidence — an explicit source gap, never an invented number. No `claude-*` alias is repointed: every `claude-fable-5-2` Codex candidate stays on `gpt-6.2-astra`, and no Opus/Sol/Neon/Carbon/Hydrogen row changes.
- 0.38.17: Fix: a provider quota refusal on the `cloud-code` transport is no longer reported as `reauth-required`. The transport answered every HTTP 403 with an `auth_failed` outcome, and Google Cloud Code signals quota exhaustion as 429 or as a 403 body carrying `RESOURCE_EXHAUSTED`; the `auth_failed` outcome flipped the account to `reauth_required`, so route diagnostics told operators to re-enroll an account whose credential was still valid. The transport now classifies quota refusals as `rate_limited` on structured evidence only — HTTP 429, or another 4xx whose JSON error body (including single-element array-wrapped and SSE `data:`-framed bodies) carries `status` `RESOURCE_EXHAUSTED`, `code` 429, an ErrorInfo `details[].reason` from a closed quota set (`RATE_LIMIT_EXCEEDED`, `RESOURCE_EXHAUSTED`, `QUOTA_EXCEEDED`, …) on a details entry whose `@type` ends with `google.rpc.ErrorInfo`, or a camelCase quota reason (`rateLimitExceeded`, `userRateLimitExceeded`, `quotaExceeded`, `dailyLimitExceeded`, `servingLimitExceeded`) on an `error.errors[]` entry with domain `usageLimits` — while `UNAUTHENTICATED` (and HTTP 401) stays an auth failure unconditionally and `PERMISSION_DENIED` is only the fallback auth class, so a real Google 403 `PERMISSION_DENIED` body carrying an ErrorInfo quota reason classifies as rate-limited while a quota-project prose 403 stays auth; in-stream SSE errors follow the same classifier; free message prose and non-JSON bodies are never quota evidence. The provider-asked `retryAfterMs` (Retry-After delay-seconds or HTTP-date header, or `google.rpc.RetryInfo` `retryDelay` with fractional seconds like "12.5s") is validated (finite, positive; past HTTP-dates rejected) and clamped to a documented 15-minute maximum (`MAX_RETRY_AFTER_MS` / `MAX_ACCOUNT_COOLDOWN_MS`, exported with `DEFAULT_COOLDOWN_MS` 60 s), so no NaN/Infinity/Invalid-Date delay can wedge an account in cooldown and a rate-limited account always recovers on its own; it lands on both the recorded outcome and the yielded error event. 401 and non-quota 403 stay `auth_failed`. Additive public contract: `RouteAvailabilityDiagnostic.code` gains `'rate-limited'` (the existing `RouteOutcomeReason` value) plus optional `retryAfterMs` / `retryAfter` fields, and `listRouteDiagnostics` emits it only for a cooldown that came from a rate-limited outcome (a non-quota cooldown — 5xx backoff or transient refresh — is never reported as `rate-limited`), decays the reported delay against the remaining cooldown, and orders diagnostics deterministically (shortest remaining rate-limited cooldown first, then `reauth-required` — never account registration order), so when every candidate fails with quota the route diagnostic is the quota/rate-limit code with the decayed retry delay, and never `reauth-required` unless the credential itself is invalid/expired. `AccountTransportAccount` gains an optional classified outcome note `lastRateLimitRetryAfterMs` (never a secret) recording whether the provider asked for a specific retry delay; it is cleared on every non-quota outcome (success, failed, auth_failed) and persisted with the cooldown in the `:public` keyring record by `LocalAccountTransportService`. In-stream SSE outcomes are recorded in a `finally` block, so a consumer break or abort at the terminal error yield cannot leave a throttled account unsuppressed. Account status handling is unchanged (`rate_limited` still means cooldown, `auth_failed` still flips `reauth_required`). This release integrates the fix with the 0.38.16 priority multi-account failover: the typed `rate_limited` refusal (including the HTTP 403 `RESOURCE_EXHAUSTED` shape) classifies as quota exhaustion in `classifyAccountFailure`, so `executePriorityAccountPlan` rotates to the next account instead of recovering or reporting `reauth-required`, and the 15-minute cooldown bounds the 0.38.16 entry noted as outstanding are now in the integrated baseline.

- 0.38.16: Add opt-in same-transport multi-account failover (`RoutePolicy.accountFailover: 'priority'`): persisted account `priority` (higher first, enrollment recency breaks ties) orders one exact route group per plan, and the mesh-owned sequential executor (`RoutePlanner.executePriorityAccountPlan`) serves the same request from the next account after a pre-commit structured 429 or a definitive auth failure. Pre-commit auth failures first refresh and replay the same account exactly once through the directory's `recoverSameAccountAttempt` port (deferring the auth outcome, never recording a false failure); provider 5xx and post-commit stream failures never rotate. Serving emits one redacted `account-served` event (`{ type, accountId }`) per logical request; observer failures never affect serving. Default policies are unchanged: without the opt-in, plans carry no priority marker and execution stays on the legacy path. The Muse weekly-quota wire shape is not classified yet (no captured fixture in this repository, T18 source-gap); only trusted structured 429 evidence rotates, and publication requires explicit owner acceptance of that limitation. Baseline dependency: this branch is built before #1171 (0.38.14) merges, so the #1171 cooldown bounds (15-minute maximum) are not yet in the integrated baseline — T22 pins `retryAfterMs` passthrough only, and #1171 must merge first per the §9 merge order. Round-2 hardening: an ambiguous 403 classifies as route-scoped `permission-denied` (never `auth-failed` or `invalid-request`); a momentarily unreachable seat (`access-unavailable`) advances to the next account instead of terminating the request; same-account recovery releases the failed acquisition before reacquiring through the optional `releaseForRecovery` deferred-outcome hook (directories enforcing one live acquisition per account must implement it) and requires an attested credential revision bound to the recovery refresh, refusing unattested or superseded replays; a pinned acquire across owner scopes refuses with the typed `scope-mismatch` code, and active priority candidates without an owner scope fail closed; abandoned streams finalize by release without recording an outcome, so the serving account is never suppressed.
- 0.38.15: Add Muse Ember 1.1 (owner request 2026-12-10): catalog profile `muse-ember-1.1` (label `Muse Ember 1.1`, provider `muse`, reasoning tier `advanced`, vision, `contextWindowTokens: 1_000_000`, `supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max']` through the shared `MUSE_REASONING_EFFORTS` table, so `MuseRuntimeClient` projects the same `reasoning: { effort }` ladder as Ember 1.0), the provider model lists, and a model-equivalence council exclusion (`council.source.json` key with regenerated digest). The id is the one listed (visible) in the local Muse provider catalog cache (schema 3, `provider_catalog`, profile `tbh`) next to `muse-ember-1.0`, with the same context limit and effort variants; no live Muse call was made. `muse-ember-1.0` stays a valid catalog id; no gateway alias, default or routing target names an Ember model, so none moved.
- 0.38.13: Add the Mistral-hosted flash fleet (owner request 2026-12-01): GLM 5.3 Flash (wire id `zai-glm-5-3-flash`, stable alias `glm-5.3-flash`) and DeepSeek 4.1 Flash (wire id `deepseek-v4-1-flash-1017`, stable alias `deepseek-4.1-flash`) as catalog profiles on provider `mistral` (reasoning tier `advanced`) with faithful `mistral-vibe` account-transport routes in `DEFAULT_TARGET_MAPPINGS`; no documented model card, so `contextWindowTokens`, `maxOutputTokens` and the `supportedEfforts` ladder stay unknown (omitted, never guessed). The aliases dereference to the wire ids in `normalizeExactModelId` with or without an effort suffix (`glm-5.3-flash-high` resolves like `zai-glm-5-3-flash-high`), and both wire ids are excluded from the model-equivalence council (`council.source.json` keys with regenerated digest).
- 0.38.12: NER prep (inventory only, no v1 implementation): pinned network-denied offline runner (`packages/llm-mesh/ner.mk`, `test-ner-offline`) plus NER service inventory with descriptor digest (`packages/llm-mesh/src/ner/`, `packages/llm-mesh/tests/ner/catalog.test.ts`).
- 0.38.11: Extend `llm-mesh-enroll` with `enroll --provider cloud-code (--from-agy | --credential-stdin) --keyring-dir <dir> (--account <id> | --create-account --owner-scope <ref>)` and strictly read-only `probe --provider cloud-code`. `--credential-stdin` accepts bounded (64 KiB) non-TTY JSON under a strict schema; `--from-agy` spawns `/usr/bin/secret-tool` with fixed arguments, no shell, allowlisted env, and a hard timeout (failing with a precise hint when absent). Enforces explicit existing account isolation (refusing unknown, removed, foreign-owner, external-seat, or other-provider accounts), allowlisted `:public` records (no spread, no default email on stdout), no rogue `.key` creation next to existing encrypted records, side-effect-free explicit-key `EncryptedFileKeyring` reads, and bidirectional compare-and-set against `LocalAccountTransportService` custodian refresh. Also adds `enroll --oauth-paste` (dedicated in-pod PKCE grant: prints the authorization URL, reads one pasted callback line, verifies `state`, no lock held during consent) and read-only `list` (account discovery from `:public`/`:owner`, never `:envelope`); `--credential-stdin` accepts Google token responses and `complete()` results under a 30 s deadline; `--from-agy` pins `secret-tool` to a same-uid `unix:path=` session bus (percent-decoded separators or escapes in the socket path are refused so the checked socket is the one GDBus parses); enroll commits `:owner` creation and the index append inside the single CAS; `CloudCodeEnrollmentProvider` is exported from `@sentropic/llm-mesh/enrollment` and its `complete()` enforces session expiry and OAuth `state` for non-loopback completion. Consumer prerequisite: deployments must run `@sentropic/llm-mesh` >= 0.38.11 on both the enrollment CLI and the custodian/refresh side for `list`, `--oauth-paste`, `probe --provider cloud-code` and the bidirectional CAS guarantee above; an older custodian (for example 0.38.4) has none of those commands and no CAS, so enrollment against it must be serialized with that deployment's own writer lock (PROD immo: the `.refresh.lock`-guarded keyring-import path in the README) and remains an owner-approved act. `--from-agy` keeps the accepted libsecret limitation: `secret-tool lookup` is a subset match across collections (first unlocked match, possible unlock prompt) on a pinned same-uid bus whose Secret Service owner is not verified.
- 0.38.10: Add real Claude 5.5 catalog profiles (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`) on provider `anthropic` with `contextWindowTokens: 1_000_000`, `maxOutputTokens: 128_000`, and `supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max']`. Owner rule: the bare ids stay gateway aliases on every surface (product gateway, count_tokens, native allowlist, product catalog and app chat keep the 0.38.6 alias contract) via `GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS` / `isGatewayAliasOnlyClaudeModelId`, so existing `claude-*-5-5*` gateway routing (Muse / Codex / Cloud Code / GLM) remains unchanged; the real models are reachable only through an explicit `anthropic:` / `claude-code` qualified request on the claude-code seat, never through `ANTHROPIC_API_KEY` or any other Anthropic credential and never as a fallback. Wire per-request reasoning effort validation and `--effort` forwarding on `ClaudeCodeRuntimeClient` and `NodeClaudeCodeCliRunner` (rejecting unsupported values such as `none`, `ultra`, or non-effort reasoning fields before spawning). Harden `probeClaudeCodeCliCapabilities` and `NodeClaudeCodeCliRunner` for Claude Code 2.1.330+: parse `claude --help` strictly by declared option lines (ignoring prose and longer flag prefixes) for mandatory confinement (`--tools`, `--strict-mcp-config`, `--no-session-persistence`) and headless invocation flags (`-p`, `--verbose`, `--output-format` with `stream-json`, `--model`, `--effort`) with error messages naming the missing flags; treat `--system-prompt-file` (omitted from 2.1.330 `--help` while still accepted by the CLI) as required only when `systemPromptFile` / `requireSystemPromptFile` is set, establishing positive token-free CLI evidence (declared in `--help` or missing-file error on a sandbox probe) and refusing with a distinct `--system-prompt-file` error otherwise. Align multi-seat effort mappings and catalog `supportedEfforts`: map `max` to `XHIGH` (`-xhigh`) on Cloud Code `CLOUD_CODE_XHIGH_MODEL_IDS` (`gemini-4-neon`, `gemini-4-hydrogen`) while keeping `HIGH` clamping on `gemini-4-argon` and `gemini-4-carbon`; clamp `MistralRuntimeClient` `reasoning_effort` to declared `supportedEfforts` (`mistral-large-4`: `low`/`medium`/`high`; `zai-glm-5-3`: `low`/`high`/`max`); add `'max'` to `CodexReasoningEffort` and `supportedEfforts` to `gpt-6-luna`.
- 0.38.9: Project validated reasoning controls on `MuseRuntimeClient` (`POST /v1/responses`): send `reasoning: { effort, summary }` with the per-model tiers of the single mesh table `MUSE_REASONING_EFFORTS` in `catalog.ts` (shared with the catalog `supportedEfforts`; official Meta Reasoning docs: `low`..`max` on `muse-spark-1.3`, `muse-wonder-1.0`, `muse-wonder-full-1.0` and `muse-ember-1.0`; `low`..`xhigh` on `muse-spark-1.3-contributor` — `max` "isn't available" there; `low`..`xhigh` on `muse-spark-1.2` ids per the local provider catalog cache (schema 3, `provider_catalog`, profile `tbh`), the Meta docs giving no 1.2 range), rejecting unsupported efforts (including `none`), unknown models, `reasoning.enabled` and `reasoning.budgetTokens` with `400 unsupported_projection` before any I/O (refusal, never a silent clamp, on Muse). The `muse` transport now declares `reasoning-controls` (R5-MAJ-1 superseded for this Responses client only; Chat egress unchanged; no live dispatch claimed — authenticated seat probe still pending). Disclosed activation: launch-alias Muse candidates, which previously always died before I/O, can now dispatch in hosts wiring `MuseRuntimeClient` (default Spark contributor tier; `max` aliases routed to contributor fail closed under the cap above); pinned by `tests/muse-routing-seam.test.ts`. The same declaration also makes Muse eligible again for reasoning-bearing requests the planner previously routed away from Muse to other transports (non-faithful aliases; in the gateway host mostly summary-only requests there, while direct `createRoutePlanner` consumers see the shift for every reasoning request; a newly enrolled Muse seat then ranks first by enrollment recency and the seam replaces the caller effort with the alias effort). Known precision loss (owner acceptance required before merge): the per-model refusals above are precise at `MuseRuntimeClient` (`400 unsupported_projection`, `param: reasoning`), but through `llm-gateway` they currently surface as the frozen generic `400 invalid_request` without `param`, where base named `unsupported_parameter` + `reasoning` (spec §16.7); restoring the named field needs a gateway follow-up with its own version bump, and the current generic shape is pinned by `llm-gateway` real-planner tests running a real client. The exported effort table and its arrays are frozen so no consumer can widen the validator; out-of-ladder efforts (`minimal`, `ultra`) are worded as mesh-ladder refusals, not model limitations. The `llm-mesh-enroll probe` now forwards `--effort` as `reasoning: { effort }` and echoes `effort` plus `finishReason`, so the deferred per-model/effort seat probe is executable (still not run live). Through the gateway the refused pairs also cost one attempt after account acquisition (lease, persisted outcome, possibly one seat-token refresh) where base refused with zero attempts; the recommended field-carry follow-up restores the named field only, and only planner effort-awareness restores the zero-attempt refusal.
- 0.38.6: Add GPT-6.2 Sol (`gpt-6.2-sol`, label `GPT-6.2 Sol`) to catalog (`contextWindowTokens: 1_050_000` per OpenAI model docs; `supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max']` per Codex CLI `0.171.0` `models_cache.json` and OpenAI docs), providers, routing targets, and equivalence council exclusions. Map every `claude-opus-5-5` alias (`base`, `high`, `xhigh`, `max`, `medium`, `low`) on the Codex slot to `gpt-6.2-sol` while keeping the existing per-row effort mapping and leaving the Cloud Code slot (`gemini-4-neon`) and all other aliases unchanged. Remove the six `claude-fable-5-1` aliases (`base`, `high`, `xhigh`, `max`, `medium`, `low`) and retire `claude-fable-5-1` from target resolution, route selection, planning, quoting, and default account inventories (`unknown-model`); callers must use `claude-fable-5-2` (`gpt-6-astra` and `gemini-4-argon` remain in the catalog).
- 0.38.4: Add Gemini 4 Neon (`gemini-4-neon`), Gemini 4 Hydrogen (`gemini-4-hydrogen`), GPT-6.2-Astra (`gpt-6.2-astra`), and GPT-6.1 Terra (`gpt-6.1-terra`) to catalog, providers, routing targets, and council listings. Apply the owner final 2026-11-18 mapping with explicit `codexEffort` and `cloudEffort` on every row: Opus 5.5 serves GPT-6.1 Sol at +1 effort rung (max on GPT-6.2-Astra max) and Gemini 4 Neon (base/medium -> medium, low -> low, high -> high, xhigh/max -> xhigh); Fable 5.2 serves GPT-6.2-Astra (base -> medium, 1:1 up to max) and Gemini 4 Carbon (base/medium -> medium, low -> low, high/xhigh/max -> high); Sonnet 5.5 serves GPT-6.1 Terra and new Haiku 5.5 serves GPT-6 Luna (base -> medium, 1:1 up to max), both with Gemini 4 Hydrogen (base/medium -> medium, low -> low, high -> high, xhigh/max -> xhigh). Fable 5.1 stays unchanged on GPT-6 Astra and Gemini 4 Argon high; Argon stays in the catalog. Cloud Code transport sends `XHIGH` / `-xhigh` to the wire only for `gemini-4-neon` and `gemini-4-hydrogen` while keeping the `HIGH` clamp for models without xhigh (Argon, Carbon).
- 0.38.3: Fix the Muse device-flow seat lifetime: the minted API key no longer inherits the OAuth `expires_in` (unknown expiry `''` reads ready and is validated on use). The device-flow access token is persisted in the sealed credential envelope and re-mints the serving key when the provider rejects it or when a measured mint expiry lapses; the refresh-token grant is used only when present. Muse 401/403 now carries `code: AUTHENTICATION_FAILED` so refresh and serving rejections map to reauth, never transport. Readiness and custodian diagnostics report `expiry unknown, validated on use` for device seats instead of flipping at the first call.
- 0.38.2: Muse serving now emulates the Muse Code client: `MuseRuntimeClient` serves on the Responses wire (`POST /v1/responses`) with the measured muse client identity (`muse-build/1.4.23` User-Agent via `MUSE_CLIENT_USER_AGENT`, `x-client-id: tbh:exec`, and the gateway/thread session headers when the account carries a stable session id). The legacy Chat wire (`/v1/chat/completions`) refuses enrolled seat keys with `403 client_attestation_denied` under every header set while the same seat key serves 200 on `/v1/responses` (live A/B, 2026-11-17), so Muse seats were silently unservable through the mesh client.
- 0.38.1: Cloud Code now announces the provider CLI identity (`antigravity/cli/1.5.9 … cl=1021519450 …`, shared `CLOUD_CODE_USER_AGENT` / `CLOUD_CODE_CLIENT_VERSION` for catalogue, enrollment metadata and generation). The previous `antigravity/cli/1.1.10` identity made Cloud Code hide `gemini-4-argon` (catalogue miss, 404 on generation) while agy on the same seat was served, which the gateway surfaced as a 503. A model missing from the account catalogue now fails with `statusCode: 404`, `code: 'model_not_found'` (unknown model) instead of an untyped error mapped to 503.
- 0.36.0: add `gemini-4-carbon` (Gemini Cloud Code model mirroring Argon capabilities) and `claude-fable-5-2` (Anthropic claude-code model mirroring Fable 5.1). Fable 5.2 launch aliases serve Gemini 4 Carbon on the Cloud Code slot (owner mapping 2026-11-10) with GPT-6 Astra on the Codex slot; the mapped base/high/xhigh aliases carry no Muse candidate.

## 0.35.0

- New `llm-mesh-enroll` bin (`./dist/node/cli/bin.js`, dedicated entry
  without a filename guard): device-flow enrollment CLI (muse-code and
  codex) with `enroll` (prints only the verification URL plus user code
  plus expiry, polls, then persists into `EncryptedFileKeyring`) and
  `probe` (one minimal generate through `MuseAdapter`/`MuseRuntimeClient`
  for muse-code seat accounts, prints status plus latency plus usage only).
  `probe` refuses any non-`muse-code` provider flag and verifies the stored
  `:public` provider before any token leaves the keyring. The keyring key
  is read from the env var named by `--keyring-key-env` (never from argv)
  and must hold 32 bytes as 64 hex chars or 44/43-char base64; a human
  passphrase is refused. Upstream error bodies are never relayed (status
  only); keyring read failures map to exit 5, a corrupt credential record
  to exit 6. A probe 402 maps to `billing_not_configured` on the non-seat
  `muse.ts` direct-key path.
- `EncryptedFileKeyring` accepts an explicit 32-byte master key (second
  constructor argument, re-exported `deriveKeyringMasterKey` /
  `resolveKeyringMasterKey` helpers from `@sentropic/llm-mesh/node`), so
  CLI keyrings stay unlockable by an env-held key without changing the
  default `.key`-file behavior. `completeMuseDeviceImport` forwards
  `maxAttempts` to the provider poll.

## 0.34.1

- Patch on the 0.34 line (consumer ranges `llm-gateway ^0.34.0`, cluster-mesh `<0.35.0` admit 0.34.x): concrete Node Claude seat host (`@sentropic/llm-mesh/node`).
- `NodeClaudeCodeCliRunner` spawns the `claude` CLI headless (`-p --verbose --output-format stream-json`, `--model`, `--effort`, optional `--system-prompt-file`; `--verbose` is required with stream-json on the 2.1 line), feeds the projected prompt over stdin, and normalizes stream-json output to `ClaudeCodeCliEvent`. The seat OAuth access projection travels as `CLAUDE_CODE_OAUTH_TOKEN` in the child env only (never argv); the child env is an allowlist (PATH plus locale/timezone knobs) with auth/endpoint/cloud carriers purged, so ambient key auth can neither override the seat grant nor leak to the CLI. Confinement: `--tools ""`, `--strict-mcp-config` with no `--mcp-config`, `--no-session-persistence`, and a fresh sandbox directory as cwd, HOME and `CLAUDE_CONFIG_DIR`; a non-empty tool/MCP inventory in the CLI init line fails the run closed immediately with no further event emitted, a successful run always observed an `init` line, and requests carrying tool definitions are refused before spawning. Timeouts and aborts escalate from a group SIGTERM to a group SIGKILL with pipe teardown and close await; stdout is line/total capped and stderr byte-capped. The probe spawns detached with close-drained output and pins the `stream-json` value plus the `-p` headless switch. Quota signals (5-hour session limit, rate limits, overload, matched on CLI-owned message fields only) surface as the typed `ClaudeCliQuotaError` (status 429, retryable `rate_limit`); every other host failure is a fixed-message runner error carrying no CLI output.
- `ClaudeCodeRuntimeClient` passes quota signals through as a fresh typed `claude_cli_rate_limited` failure (numeric fields only, secret boundary intact), so `AnthropicAdapter.normalizeError` yields a retryable `rate_limit` for the consumer quota circuit.
- Factory `createClaudeSeatAnthropicClient` plus `probeClaudeCodeCliCapabilities` (`claude --version` minimum 2.1 plus `claude --help` confinement-flag check, both with a token-free allowlist env) for consumers building `clients.anthropic`; `./node` also re-exports `ClaudeCliQuotaError` for consumer `instanceof` handling.
## 0.34.0

- Custodian Lot 1 (new surface, minor): proactive refresh cycle
  (`runCustodianRefreshCycle`) over mesh-managed accounts inside the skew
  window (25 percent of credential TTL remaining from issuance, 10 min
  floor, injected clock), per-account secret-free custody-state report.
  Definitive refresh failures flip `reauth_required` early and emit a
  secret-free `ReauthAlertSink` event (diagnostic account ref only, once per
  epoch). Only provably unconsumed failures defer without flipping
  (explicit 429/5xx token-endpoint responses, typed local preparation
  failures); timeouts, resets, mint/persistence failures after a possible
  grant rotation (typed `MusePostRotationError`), and unknown shapes flip
  fail-closed so a consumed grant is never replayed. `startCustodianLoop` /
  `stopCustodianLoop` run the hosted loop (immediate first cycle, jittered
  cadence, `onError` surface, exactly one loop per owner scope); the
  custodian controls live on the administrative facade. External seats stay
  skipped (an expired or unknown-expiry one reads reauth-required without
  flipping); grant-less credentials warn once inside the window
  (`expiring-no-grant`, upcoming expiry exposed in the report) and flip on
  expiry for a planned re-enrollment. A CLI-imported Muse credential carries
  no refresh grant yet refreshes through the cycle (CLI store re-read),
  unlike direct-billed Muse keys (`auth_type: 'api_key'`).

## 0.33.0

- Seat onboarding (design r3, lots L1–L5): the `SeatOnboardingV1` contract
  and fail-closed validators, the agy canonicalizer and node-side capture,
  two-stage materialization (`materialiseSeatEnvelopes`,
  `materialiseCellHome`) with launch-gate derivation and `eraseSeatHome`,
  the claude/muse/codex projections with the Q2-limited trust write, and the
  L5 stored seat record: `importSeatBundle` accepts an optional `onboarding`
  block (validated and bound before any registration), persists a versioned
  seat record per seat account, backfills it on idempotent reimport, and
  deletes it on removal; the facade gains `exportSeatBundle`, which returns
  the stored bundle and block verbatim and refuses with typed
  `seat-export-unavailable:<reason>` (`not-a-seat`, `record-missing`,
  `lineage-mismatch`, `owner-mismatch`, `record-invalid`).

## 0.32.4

- `EncryptedFileKeyring` reads are now side-effect free: `getSecret` (the
  `listAccounts` → `restorePersistedAccounts` → keyring read chain) no longer
  runs `mkdir`/`chmod`, so reads work on read-only mounts (seat export) without
  EROFS and no longer bump the keyring directory ctime on every read.
- A read requires the keyring directory to be `0700` and the master key
  `0600`. Wrong modes refuse with the typed `keyring_insecure_permissions`
  error (`KeyringInsecurePermissionsError`, exported from
  `@sentropic/llm-mesh/node`) and are never repaired silently. A missing
  directory or master key on a read keeps the existing not-found behaviour and
  creates nothing.
- The write path still creates the keyring and master key, and now sets modes
  only when they differ.

## 0.28.0

- Add `@sentropic/llm-mesh/speech` and root exports for the provider-neutral
  live speech contract, binary frames, partial revisions and duplex ports.
- An independent `SpeechEngineCatalogue` lists every model revision, adapter
  and placement, including STT/TTS engines outside the LLM model catalogue.
  `getModelSpeechCapabilities(providerId, modelId, catalogue?)` returns all
  qualified tuples; an empty array means unqualified. Provider and chat model
  capabilities do not inherit speech claims.
- Negotiate languages, voices and regions through supported sets. Account and
  resource references remain opaque session selectors for gateway admission.
- Migration: `ModalityCapabilities.output` now includes `audio`; consumers
  with exhaustive output-modality switches must handle it. Existing text
  models keep their output modalities and routing unchanged.

## 0.27.0 candidate

- Exact provider/model identity is now the default for canonical resolution,
  quotes and planning. A Claude request cannot silently become an Argon,
  Muse or Codex request. Identity aliases such as the Vibe wire name remain.
- Migration: trusted low-level callers that intentionally use the existing
  equivalence tables must select `allowEquivalentModels: true` explicitly.
  Durable gateway sessions instead commit a frozen `LaunchRoutingContract`
  with mapping ID/revision/content digest, model grants, authorized accounts,
  independent rotation consent and preserved effort. Old sessions do not
  inherit this consent. Conflicting overrides refuse.
- The `RouteAffinityStore` port acknowledges first pins and account epochs
  durably before output. Restart and memory eviction reload protected pins;
  missing/deleted pins refuse. A sticky account never authorizes an obsolete
  model. Same-model account rotation records cache-continuity risk.
- Muse Chat now also rejects unproved reasoning controls on direct adapter
  calls, before network I/O. No native Responses transport or CLI qualification
  is claimed by this candidate.

## 0.26.1

- CI seat envelope `SeatBundleV1` for the five CLI seats (agy, codex, vibe,
  muse, claude): frozen identity with issuing client and endpoint family,
  channel-granted authority validation, native-store references and refresh-less
  consumer projections, exported from `@sentropic/llm-mesh/node` only.
  Synthetic fixtures and validators; native profiles stay unverified.

- Responses execution features: per-transport support table
  (`reasoning-context`, `custom-tools`, `verbosity` on Codex;
  `named-tool-choice`, `parallel-tool-control`, `explicit-output-ceiling`,
  `strict-schema` on Muse — no `reasoning-controls` (R5-MAJ-1: no proven
  Meta Chat reasoning slot, reasoning requests fail closed);
  `strict-schema` on Mistral Vibe) with fail-closed planning/quoting
  eligibility, plus the native Responses carrier (`customTools`,
  `functionToolRefs`, reasoning artifacts, context, verbosity, cache hints)
  projected by the Codex adapter and bare→qualified tool-name requalification
  on all three Responses adapters.
- `mistral-vibe-cli-latest` alias resolving to the pinned
  `mistral:mistral-medium-3.5`/`mistral-vibe` target (no duplicate profile).
- Muse Wonder (`muse-wonder-1.0`) + Wonder Full (`muse-wonder-full-1.0`)
  catalog entries, `muse`/`muse` routing targets and council listing
  (owner request 2026-10-13, Full id corrected 2026-10-14); same
  transport-keyed Responses execution set as Spark (minus
  `reasoning-controls`, R5-MAJ-1), gateway default unchanged.
- Gemini 4 Argon (`gemini-4-argon`) catalog entry, `gemini`/`cloud-code`
  routing target and council listing (owner request 2026-10-14); same
  `gemini-3.8-flash` pattern (`gemini-4-argon-low|medium|high` resolve per
  effort through the generic Cloud Code wire suffix, no transport change).
- Argon/Wonder serving table (owner request 2026-10-15, Artificial Analysis
  Intelligence Index read 2026-10-15): the cloud slot serves `gemini-4-argon`
  at high effort for Opus 5.5 (base/medium/high/xhigh/max), Sonnet 5.5
  (high/xhigh/max) and every Fable 5.1 row (Opus 5.5 low + Sonnet 5.5 medium
  keep 3.8 Flash high, Sonnet 5.5 low moves to 3.8 Flash medium); the muse
  slot serves `muse-wonder-full-1.0` on Opus 5-5 max/xhigh + Sonnet 5-5 max,
  `muse-wonder-1.0` on Opus 5-5 base/medium/high + Sonnet 5-5 xhigh + every
  Fable 5.1 row, Spark kept elsewhere. Muse efforts and the named-400
  capability rule unchanged.
- **Rupture:** `admitRoute` requires `subject` (budget admission). This
  required field justifies the minor bump.
- Codex device-flow network tolerance: poll + token-exchange retry (3
  retries, linear backoff); exhaustion carries cause + URL, never bare
  `fetch failed`.
- 503 diagnostics in body: per-transport causes on no-route, subsystem
  naming (`authentication` / `account` / `budget service temporarily
  unavailable`), expiry timestamp + repair action on reauth-required.

## 0.24.1

- Replace the exclusive `claude-opus-5-5` alias with standard multi-candidate
  routes for the `claude-opus-5-5` and `claude-sonnet-5-5` families
  (base/high/xhigh/max/medium/low): Muse contributor first, then Codex, then
  Cloud Code. Every launch alias now carries all three fallback transports,
  so any single enrolled transport serves any requested id.
- Codex slot policy: `gpt-6-astra` only for `claude-opus-5-5-max` and the
  `claude-fable-5-1` family, otherwise `gpt-6.1-sol` at +1 effort rung;
  the Muse candidate follows the same +1 rule. Serving choices grounded on
  Artificial Analysis Intelligence Index v4.3.2.
- Remove the exclusive-alias guards: owner-scoped overrides and council
  equivalents apply to every alias, stale affinities are served sticky
  without migration, and `no-route` is returned only when no candidate
  transport holds a usable account.
- GLM 5.3 supplemental fallback (owner decision 2026-10-08): the Claude 5.5
  families and the Fable 5.1 family gain the `zai-glm-5-3` candidate as the
  last fallback, mirroring the requested effort at +1 rung on the native
  low/high/max ladder (base/low/medium -> high, high/xhigh/max -> max);
  Opus 5 and Opus 4.8 keep the measured GLM-5.3 (Max) configuration.
- Patch release keeps the gateway `^0.24.0` and cluster-mesh
  `>=0.22.0 <0.25.0` dependency ranges (retargeted onto the 0.24.0 base).

## 0.22.3

- Add `gpt-6.1-sol` to the OpenAI catalog and provider registrations with a
  faithful Codex route. Existing GPT-6 Sol and Claude alias targets are preserved.
- Inherit GPT-6 Sol capabilities and task hints as unverified; no context window
  or output limit is claimed. Codex availability is unverified. Exclude the new
  model from benchmark equivalence.
- Patch release preserves the gateway and cluster-mesh 0.22.x dependency ranges.

## 0.22.2

- Add the exclusive `claude-opus-5-5` launch alias: every request routes to
  `openai / gpt-6-astra / codex` with no effort override and no Anthropic,
  Gemini or Muse candidate. Owner-scoped target overrides and council
  equivalents cannot replace it; per-request explicit restrictions still
  apply and may yield `no-route`.
- A stored non-Astra affinity follows an explicit `/model` switch to the
  alias: plan time treats it as absent and serves fresh Astra, a success
  rebinds it through the audited path, a failure or cancellation leaves it
  untouched. A compatible Astra affinity violating a per-request explicit
  restriction still yields `no-route`.
- The alias stays hidden from model inventory; `gpt-6-astra` remains listed
  when a ready account advertises it.

## 0.22.1

- Add GPT-6 Sol and Luna profiles, provider registrations and Codex routes;
  switch `claude-opus-5` → `gpt-6-sol`; `claude-sonnet-5`,
  `claude-sonnet-5-xhigh`, `claude-sonnet-4-6` → `gpt-6-luna` (effort preserved).
  `claude-opus-4-8` stays on `gpt-5.6-terra`.
- Conductor real calls on 2026-09-26 verified `gpt-6-sol` and `gpt-6-luna`
  with HTTP 200 on the direct OpenAI Responses API and working through Codex.
  Existing `gpt-6-astra` was also verified through ChatGPT-account Codex calls.
  Capabilities copied from gpt-5.6 (unverified);
  no context window / max output declared (unknown).
- Omit GPT-6 Terra: conductor real calls on 2026-09-26 returned HTTP 404 on
  the OpenAI API and HTTP 400 through Codex (ChatGPT account).
  Keep GPT-5.6 Terra routes and all GPT-5.6 catalog entries.
- Explicitly exclude the new models from benchmark council equivalence until
  evidence exists. Additive patch and target cutover; no public API change.

## 0.22.0

- Add the pure route quote API: `quoteRoute`, `RouteQuoteError`,
  `MAX_ROUTE_QUOTE_CANDIDATES` and the `RouteUsageCeiling`, `RouteQuoteInput`,
  `QuotedRouteCandidate`, `RouteQuote` contract types. A quote is synchronous,
  performs no I/O or clock read and never calls the account directory.
- `RoutePlanner` gains optional `quote(input)`; `InMemoryRoutePlanner` delegates
  with its council and policy profiles.
- `RoutePlanInput` gains optional `quote`; `plan()` keeps only quoted targets,
  caps attempts at the quoted maximum and throws `RoutePlanError` code
  `quote-mismatch` when the quote does not match. `RouteQuote.quotedAt` carries
  the quote instant; a pinned plan evaluates council freshness at it and
  ignores a sticky affinity to an unquoted target.
- Planning and quoting share one pure target resolution
  (`resolveRouteTargets` in `route-selection.ts`).
- Additive 0.x minor: no provider wire change.
