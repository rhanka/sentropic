import {
  geminiUnsupportedJsonSchemaKeywords,
  type CapabilitySupport,
  type ModelCapabilities,
  type ProviderCapabilities,
} from './capabilities.js';
import type { AccountTransportProviderId, TokenAuthSourceType } from './auth.js';
import type { ReasoningEffort } from './generation.js';
import {
  type KnownModelId,
  type ModelId,
  type ModelTaskHint,
  type ProviderFamily,
  type ProviderId,
  type ProviderStatus,
  type ReasoningTier,
  providerIds,
} from './providers.js';

export interface ProviderDescriptor {
  providerId: ProviderId;
  family: ProviderFamily;
  label: string;
  status: ProviderStatus;
  decisionOnly?: true;
  capabilities: ProviderCapabilities;
}

export interface ModelProfile {
  providerId: ProviderId;
  modelId: KnownModelId;
  label: string;
  reasoningTier: ReasoningTier;
  defaultTaskHints: readonly ModelTaskHint[];
  capabilities: ModelCapabilities;
}

const tokenSources = [
  'direct-token',
  'user-token',
  'workspace-token',
  'environment-token',
] as const satisfies readonly TokenAuthSourceType[];

const toolChoice = ['auto', 'required', 'none'] as const;

const textModalities = {
  input: ['text'] as const,
  output: ['text', 'json', 'tool-call'] as const,
};

const visionModalities = {
  input: ['text', 'image', 'file'] as const,
  output: ['text', 'json', 'tool-call'] as const,
};

const gemini37Modalities = {
  input: ['text', 'image', 'audio', 'video'] as const,
  output: ['text', 'json', 'tool-call'] as const,
};

const auth = (
  accountTransports: readonly AccountTransportProviderId[] = [],
) => ({
  tokenSources,
  accountTransports,
});

const capabilities = (input: {
  reasoningTier: ReasoningTier;
  structuredOutputLevel: ProviderCapabilities['structuredOutput']['jsonSchema']['level'];
  accountTransports?: readonly AccountTransportProviderId[];
  supportsReasoning?: boolean;
  streamedArgumentDeltas?: CapabilitySupport;
  unsupportedKeywords?: readonly string[];
  stringEnumsOnly?: boolean;
}): ProviderCapabilities => ({
  tools: {
    support: 'unknown',
    parallelCalls: 'unknown',
    streamedArgumentDeltas: input.streamedArgumentDeltas ?? 'unknown',
    resultContinuation: 'unknown',
    toolChoice,
  },
  streaming: {
    support: 'unknown',
    nativeProviderChunks: 'unknown',
  },
  structuredOutput: {
    support:
      input.structuredOutputLevel === 'none'
        ? 'unsupported'
        : input.structuredOutputLevel === 'json-schema'
          ? 'supported'
          : 'partial',
    strategies: ['json-object', 'json-schema', 'tool-call'],
    jsonSchema: {
      support:
        input.structuredOutputLevel === 'none'
          ? 'unsupported'
          : input.structuredOutputLevel === 'json-schema'
            ? 'supported'
            : 'partial',
      level: input.structuredOutputLevel,
      strict: input.structuredOutputLevel === 'json-schema',
      ...(input.unsupportedKeywords ? { unsupportedKeywords: input.unsupportedKeywords } : {}),
      ...(typeof input.stringEnumsOnly === 'boolean'
        ? { stringEnumsOnly: input.stringEnumsOnly }
        : {}),
    },
  },
  reasoning: {
    support:
      input.supportsReasoning === false || input.reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    tier: input.reasoningTier,
    controls:
      input.supportsReasoning === false || input.reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    visibleSummaries:
      input.supportsReasoning === false || input.reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    hiddenSignatures:
      input.supportsReasoning === false || input.reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    tokenUsageAccounting:
      input.supportsReasoning === false || input.reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
  },
  modalities: textModalities,
  auth: auth(input.accountTransports),
});

export const providerProfiles = {
  openai: {
    providerId: 'openai',
    family: 'openai',
    label: 'OpenAI',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'json-schema',
      accountTransports: ['codex'],
    }),
  },
  gemini: {
    providerId: 'gemini',
    family: 'google',
    label: 'Google Gemini',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'json-schema-subset',
      unsupportedKeywords: geminiUnsupportedJsonSchemaKeywords,
      stringEnumsOnly: true,
    }),
  },
  anthropic: {
    providerId: 'anthropic',
    family: 'anthropic',
    label: 'Anthropic Claude',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'tool-input-schema',
      accountTransports: ['claude-code'],
    }),
  },
  mistral: {
    providerId: 'mistral',
    family: 'mistral',
    label: 'Mistral AI',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'json-schema',
      accountTransports: ['mistral-vibe', 'mistral-key'],
    }),
  },
  cohere: {
    providerId: 'cohere',
    family: 'cohere',
    label: 'Cohere',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'tool-input-schema',
    }),
  },
  // Gemini-on-GCP (Model Garden): same Google model family as `gemini`, so it
  // MUST mirror the Gemini provider profile (family `google`, identical capability
  // template: json-schema-subset, gemini unsupported keywords, stringEnumsOnly).
  // The only runtime difference (GCP transport URL + ADC bearer auth) lives in api
  // Lot 3. (Provider id renamed vertex→gcp — user decision 2026-06-02, Vertex AI
  // brand retired; the endpoint host stays aiplatform.googleapis.com.)
  gcp: {
    providerId: 'gcp',
    family: 'google',
    label: 'Google Cloud',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'json-schema-subset',
      unsupportedKeywords: geminiUnsupportedJsonSchemaKeywords,
      stringEnumsOnly: true,
    }),
  },
  // Local provider: an OpenAI-compatible endpoint hosted on the machine (e.g.
  // the Laneformer 2B sidecar on 127.0.0.1:8089). Uses the OpenAI wire family.
  // No reasoning and no structured-output enforcement (a latency-first chat
  // model). The baseURL/transport is wired in the api/gateway layer; this
  // package stays transport-free. Disabled by default at the gateway level.
  local: {
    providerId: 'local',
    family: 'openai',
    label: 'Local',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'none',
      structuredOutputLevel: 'none',
    }),
  },
  // Meta Muse (Muse Code 1.3): agentic coding model served via the `muse`
  // account transport (CLI login import) or MUSE_API_KEY. The account
  // transport serves the native Responses wire (`POST /v1/responses`):
  // reasoning nests as `reasoning: { effort, summary }` per the official
  // Meta Reasoning docs (see MUSE_REASONING_EFFORTS); no live dispatch is
  // claimed here. Structured output stays at the conservative
  // `tool-input-schema` (partial) template.
  muse: {
    providerId: 'muse',
    family: 'meta',
    label: 'Meta Muse',
    status: 'planned',
    capabilities: capabilities({
      reasoningTier: 'advanced',
      structuredOutputLevel: 'tool-input-schema',
      accountTransports: ['muse'],
    }),
  },
  typesafe: {
    providerId: 'typesafe', family: 'typesafe', label: 'TypeSafe', status: 'planned', decisionOnly: true,
    capabilities: {
      decision: { support: 'supported' },
      tools: { support: 'unsupported', parallelCalls: 'unsupported', streamedArgumentDeltas: 'unsupported',
        resultContinuation: 'unsupported', toolChoice: [] },
      streaming: { support: 'unsupported', nativeProviderChunks: 'unsupported' },
      structuredOutput: { support: 'unsupported', strategies: [],
        jsonSchema: { support: 'unsupported', level: 'none', strict: false } },
      reasoning: { support: 'unsupported', tier: 'none', controls: 'unsupported', visibleSummaries: 'unsupported',
        hiddenSignatures: 'unsupported', tokenUsageAccounting: 'unsupported' },
      modalities: { input: [], output: [] },
      auth: { tokenSources: ['environment-token'], accountTransports: [] },
    },
  },
} as const satisfies Record<ProviderId, ProviderDescriptor>;

const modelCapabilities = (
  providerId: ProviderId,
  reasoningTier: ReasoningTier,
  options: {
    vision?: boolean;
    modalities?: ModelCapabilities['modalities'];
    reasoning?: Pick<ModelCapabilities['reasoning'], 'supportedEfforts' | 'defaultEffort'>;
  } = {},
): ModelCapabilities => ({
  ...providerProfiles[providerId].capabilities,
  modalities: options.modalities ?? (options.vision
    ? visionModalities : providerProfiles[providerId].capabilities.modalities),
  reasoning: {
    ...providerProfiles[providerId].capabilities.reasoning,
    ...options.reasoning,
    support:
      providerProfiles[providerId].capabilities.reasoning.support === 'unsupported' ||
      reasoningTier === 'none'
        ? 'unsupported'
        : providerProfiles[providerId].capabilities.reasoning.support,
    tier: reasoningTier,
    controls:
      providerProfiles[providerId].capabilities.reasoning.support === 'unsupported' ||
      reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    visibleSummaries:
      providerProfiles[providerId].capabilities.reasoning.support === 'unsupported' ||
      reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    hiddenSignatures:
      providerProfiles[providerId].capabilities.reasoning.support === 'unsupported' ||
      reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
    tokenUsageAccounting:
      providerProfiles[providerId].capabilities.reasoning.support === 'unsupported' ||
      reasoningTier === 'none'
        ? 'unsupported'
        : 'unknown',
  },
});

// Single source of truth for Muse reasoning efforts in this package: the
// catalog profiles below and MuseRuntimeClient both read this map, so the
// declared supportedEfforts can never drift from the wire validator.
// Official Meta Reasoning docs (https://dev.meta.ai/docs/reasoning,
// re-checked 2026-11-23): `max` is supported by muse-wonder-1.0,
// muse-spark-1.3 and muse-ember-1.0, and "isn't available with
// muse-spark-1.3-contributor"; Muse docs add Muse Wonder Full at
// `max` in Muse. A local muse catalog cache listing a contributor
// max variant does not override that primary source. `none` returns
// HTTP 400 on Wonder/Spark/Ember, so no row lists it; upstream `minimal`
// is outside the mesh ReasoningEffort ladder. The spark-1.2 `xhigh`
// ceiling is NOT from those docs (they give no range for 1.2): it comes
// from the local muse provider catalog cache (schema 3, source
// `provider_catalog`, profile `tbh`), whose `reasoning_effort_variants`
// for both spark-1.2 ids run minimal..xhigh. The spark-1.2 rows serve
// direct MuseRuntimeClient callers (no mesh catalog profile for 1.2).
// Frozen below: this public table is shared by reference with every Muse
// profile's supportedEfforts, so a consumer mutation must never be able
// to widen the wire validator process-wide.
const MUSE_LOW_TO_MAX: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const MUSE_LOW_TO_XHIGH: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
export const MUSE_REASONING_EFFORTS: Readonly<Record<string, readonly ReasoningEffort[]>> = {
  'muse-spark-1.3': MUSE_LOW_TO_MAX,
  'muse-spark-1.3-contributor': MUSE_LOW_TO_XHIGH,
  'muse-wonder-1.0': MUSE_LOW_TO_MAX,
  'muse-wonder-full-1.0': MUSE_LOW_TO_MAX,
  'muse-ember-1.0': MUSE_LOW_TO_MAX,
  'muse-ember-1.1': MUSE_LOW_TO_MAX,
  'muse-spark-1.2': MUSE_LOW_TO_XHIGH,
  'muse-spark-1.2-contributor': MUSE_LOW_TO_XHIGH,
};
Object.freeze(MUSE_LOW_TO_MAX);
Object.freeze(MUSE_LOW_TO_XHIGH);
Object.freeze(MUSE_REASONING_EFFORTS);

const museModelCapabilities = (modelId: string): ModelCapabilities => {
  const base = modelCapabilities('muse', 'advanced', { vision: true });
  return {
    ...base,
    reasoning: {
      ...base.reasoning,
      supportedEfforts: MUSE_REASONING_EFFORTS[modelId],
      ...(modelId !== 'muse-wonder-full-1.0' && {
        defaultEffort: modelId.startsWith('muse-spark-') ? 'high' : 'max',
      }),
    },
  };
};

export const modelProfiles = [
  {
    providerId: 'openai',
    modelId: 'gpt-5.6-sol',
    label: 'GPT-5.6 Sol',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  // Direct OpenAI Responses API (HTTP 200) and Codex availability verified
  // by conductor real calls on 2026-09-26; capabilities copied from gpt-5.6
  // (unverified), with matching Sol task hints;
  // no context window / max output declared (unknown).
  {
    providerId: 'openai',
    modelId: 'gpt-6-sol',
    label: 'GPT-6 Sol',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  // Codex availability unverified; capabilities and task hints inherited
  // from gpt-6-sol (unverified);
  // no context window / max output declared (unknown).
  {
    providerId: 'openai',
    modelId: 'gpt-6.1-sol',
    label: 'GPT-6.1 Sol',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  // Verified 2026-11-21:
  // - Context window: 1,050,000 tokens (922k max input, 128k max output) per OpenAI
  //   model docs (https://developers.openai.com/api/docs/models/gpt-6.2-sol); Codex
  //   CLI 0.171.0 models_cache.json caps Codex sessions at 500,000 (95% effective)
  //   with max_output_tokens null (Codex backend rejects max_output_tokens, so
  //   maxOutputTokens stays omitted).
  // - Supported efforts: low/medium/high/xhigh/max per Codex CLI 0.171.0
  //   models_cache.json (which also lists `ultra`, outside mesh ReasoningEffort)
  //   and OpenAI docs (rejects `none` with HTTP 400).
  // - Remaining capability flags and task hints inherited from gpt-6.1-sol (unverified).
  {
    providerId: 'openai',
    modelId: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('openai', 'advanced', { vision: true }),
      contextWindowTokens: 1_050_000,
      reasoning: {
        ...modelCapabilities('openai', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    },
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6-astra',
    label: 'GPT-6 Astra',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    }),
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6.2-astra',
    label: 'GPT-6.2-Astra',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', { vision: true }),
  },
  // OpenAI documents the Responses API effort levels for GPT-6.3 Astra.
  {
    providerId: 'openai',
    modelId: 'gpt-6.3-astra',
    label: 'GPT-6.3-Astra',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.6-terra',
    label: 'GPT-5.6 Terra',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.6-luna',
    label: 'GPT-5.6 Luna',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  // Direct OpenAI Responses API (HTTP 200) and Codex availability verified
  // by conductor real calls on 2026-09-26; capabilities copied from gpt-5.6
  // (unverified), with matching Luna task hints;
  // no context window / max output declared (unknown).
  {
    providerId: 'openai',
    modelId: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'summary'],
    capabilities: {
      ...modelCapabilities('openai', 'advanced', { vision: true }),
      reasoning: {
        ...modelCapabilities('openai', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.5',
    label: 'GPT-5.5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('openai', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.4-nano',
    label: 'GPT-5.4 Nano',
    reasoningTier: 'standard',
    defaultTaskHints: ['chat'],
    capabilities: modelCapabilities('openai', 'standard', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'none' },
    }),
  },
  {
    providerId: 'openai',
    modelId: 'gpt-4.1-nano',
    label: 'GPT-4.1 Nano',
    reasoningTier: 'none',
    defaultTaskHints: ['doc'],
    capabilities: modelCapabilities('openai', 'none'),
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.7-flash',
    label: 'Gemini 3.7 Flash',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_000_000,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced').reasoning,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      maxOutputTokens: 65_536,
    },
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_000_000,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced').reasoning,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      maxOutputTokens: 65_536,
    },
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-4-argon',
    label: 'Gemini 4 Argon',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }).reasoning,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
    },
  },
  // Gemini 4 Helium (owner request 2026-12-19): direct Gemini API lists
  // `models/gemini-4-helium` (next to hydrogen/argon/carbon/neon); Cloud Code
  // `fetchAvailableModels` serves it on the effort-suffixed wire ids
  // `gemini-helium-{low,medium,high,xhigh}` (agy label "Gemini Helium
  // (Medium)"). `gemini-helium` stays a routing alias and the Cloud Code wire
  // base id. Context window and max output follow the account
  // fetchAvailableModels entry (maxTokens 1048576, maxOutputTokens 262144).
  // Pricing is unset (no verified price source in this repository).
  {
    providerId: 'gemini',
    modelId: 'gemini-4-helium',
    label: 'Gemini 4 Helium',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 262_144,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
    },
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
    },
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
      reasoning: {
        ...modelCapabilities('gemini', 'advanced', { modalities: gemini37Modalities }).reasoning,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.5-flash',
    label: 'Gemini 3.5 Flash',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('gemini', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash Lite',
    reasoningTier: 'standard',
    defaultTaskHints: ['chat'],
    capabilities: modelCapabilities('gemini', 'standard', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high'] },
    }),
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-5',
    label: 'Sonnet 5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: modelCapabilities('anthropic', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-5',
    label: 'Opus 5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('anthropic', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    // Superseded by Opus 5 as the default Opus, but still explicitly selectable
    // (owner decision 2026-07-25: keep 4.8 callable; client apps migrate their
    // DEFAULT to Opus 5 to simplify the user choice).
    providerId: 'anthropic',
    modelId: 'claude-opus-4-8',
    label: 'Opus 4.8',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('anthropic', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  // Verified 2026-11-22 against Anthropic platform docs and Claude Code CLI 2.1.330:
  // all three Claude 5.5 models have 1M context, 128K max output, adaptive thinking,
  // and accept low/medium/high/xhigh/max efforts (`none` is unsupported and rejected).
  // Gateway launch-alias rows for these ids remain alias-only (Muse/Codex/Cloud/GLM)
  // via GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS in routing-targets.ts.
  // Anthropic documents the same limits and effort range for Opus and Sonnet 5.6.
  // The catalogue reflects the mesh Claude Code runner's medium default.
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-5-5',
    label: 'Opus 5.5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('anthropic', 'advanced', { vision: true }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: {
        ...modelCapabilities('anthropic', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-5-6',
    label: 'Opus 5.6',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('anthropic', 'advanced', { vision: true }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: {
        ...modelCapabilities('anthropic', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-5-5',
    label: 'Sonnet 5.5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: {
      ...modelCapabilities('anthropic', 'advanced', { vision: true }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: {
        ...modelCapabilities('anthropic', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-5-6',
    label: 'Sonnet 5.6',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: {
      ...modelCapabilities('anthropic', 'advanced', { vision: true }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: {
        ...modelCapabilities('anthropic', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-5-5',
    label: 'Haiku 5.5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('anthropic', 'advanced', { vision: true }),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: {
        ...modelCapabilities('anthropic', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
      },
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-fable-5',
    label: 'Fable 5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('anthropic', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-fable-5-1',
    label: 'Fable 5.1',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('anthropic', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    label: 'Fable 5.2',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('anthropic', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'mistral',
    modelId: 'mistral-small-2603',
    label: 'Mistral Small 4',
    reasoningTier: 'standard',
    defaultTaskHints: ['chat'],
    capabilities: modelCapabilities('mistral', 'standard', {
      vision: true,
      reasoning: { supportedEfforts: ['none', 'high'] },
    }),
  },
  {
    providerId: 'mistral',
    modelId: 'magistral-medium-2509',
    label: 'Magistral Medium',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('mistral', 'advanced'),
  },
  // Mistral Large 4 ("Le Chonk", public preview 2026-10-06): natively
  // multimodal flagship MoE (1.05T total / 52B active, 1.6B vision encoder),
  // 1M-token context. Structured Outputs + Function Calling on the Mistral
  // API. Reachable via the `mistral-vibe` account transport (plan-billed) or
  // a direct MISTRAL_API_KEY.
  {
    providerId: 'mistral',
    modelId: 'mistral-large-4',
    label: 'Mistral Large 4',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('mistral', 'advanced', { vision: true }),
      contextWindowTokens: 1_000_000,
      reasoning: {
        ...modelCapabilities('mistral', 'advanced', { vision: true }).reasoning,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      },
    },
  },
  // Mistral Medium 3.5: Vibe CLI default model (alias `mistral-medium-3.5`,
  // display "Mistral Medium 3.5"). Model card per the installed Vibe CLI:
  // 256K context, image input, high thinking. Served on api.mistral.ai via
  // the `mistral-vibe` account transport like the native fleet.
  {
    providerId: 'mistral',
    modelId: 'mistral-medium-3.5',
    label: 'Mistral Medium 3.5',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...modelCapabilities('mistral', 'advanced', { vision: true }),
      contextWindowTokens: 262_144,
      reasoning: {
        ...modelCapabilities('mistral', 'advanced').reasoning,
        supportedEfforts: ['none', 'high'],
      },
    },
  },
  // Z.ai GLM 5.3 hosted by Mistral: third-party open-weight coding model
  // (EU-hosted, served without Mistral modifications), text-only input,
  // always-on reasoning with low/high/max efforts, 1M context and 128K
  // max output. Structured Outputs + Function Calling on the Mistral API;
  // same `mistral-vibe` account transport as the native fleet.
  {
    providerId: 'mistral',
    modelId: 'zai-glm-5-3',
    label: 'GLM 5.3 (Mistral)',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: {
      ...modelCapabilities('mistral', 'advanced'),
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 131_072,
      reasoning: {
        ...modelCapabilities('mistral', 'advanced').reasoning,
        supportedEfforts: ['low', 'high', 'max'],
      },
    },
  },
  // Mistral documents the effort levels for this hosted GLM ID.
  {
    providerId: 'mistral',
    modelId: 'zai-glm-5-3-flash',
    label: 'GLM 5.3 Flash (Mistral)',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: modelCapabilities('mistral', 'advanced', {
      reasoning: { supportedEfforts: ['low', 'high', 'max'] },
    }),
  },
  // DeepSeek 4.1 Flash hosted by Mistral (owner request 2026-12-01): fast
  // reasoning model served on the Mistral API wire under
  // `deepseek-v4-1-flash-1017`. No model card verified at declaration
  // time: context window, max output and the effort ladder stay unknown
  // (omitted). Structured Outputs + Function Calling per the Mistral API;
  // same `mistral-vibe` account transport as the native fleet or a direct
  // MISTRAL_API_KEY. Stable alias `deepseek-4.1-flash` (routing-targets.ts).
  {
    providerId: 'mistral',
    modelId: 'deepseek-v4-1-flash-1017',
    label: 'DeepSeek 4.1 Flash (Mistral)',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured'],
    capabilities: modelCapabilities('mistral', 'advanced'),
  },
  // Mistral 5 Flash and Mistral 5 Nano (owner request 2026-12-18): native
  // Mistral 5 fast tiers listed by api.mistral.ai/v1/models under
  // `mistral-5-flash` / `mistral-5-nano`, with the dated aliases
  // `mistral-5-0-flash` / `mistral-5-0-nano` (routing-targets.ts). No model
  // card verified at declaration time: the reasoning tier follows the
  // small-tier `mistral-small-2603` pattern (`standard`, chat hint); vision,
  // context window, max output and the effort ladder stay unknown (omitted,
  // never guessed). Same `mistral-vibe` account transport as the native
  // fleet or a direct MISTRAL_API_KEY.
  {
    providerId: 'mistral',
    modelId: 'mistral-5-flash',
    label: 'Mistral 5 Flash',
    reasoningTier: 'standard',
    defaultTaskHints: ['chat'],
    capabilities: modelCapabilities('mistral', 'standard'),
  },
  {
    providerId: 'mistral',
    modelId: 'mistral-5-nano',
    label: 'Mistral 5 Nano',
    reasoningTier: 'standard',
    defaultTaskHints: ['chat'],
    capabilities: modelCapabilities('mistral', 'standard'),
  },
  {
    providerId: 'cohere',
    modelId: 'command-a-03-2025',
    label: 'Command A',
    reasoningTier: 'standard',
    defaultTaskHints: ['chat'],
    capabilities: modelCapabilities('cohere', 'standard'),
  },
  {
    providerId: 'cohere',
    modelId: 'command-a-reasoning-08-2025',
    label: 'Command A R.',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: modelCapabilities('cohere', 'advanced'),
  },
  // Gemini-on-GCP (Model Garden) models mirror the two `gemini` AI-Studio models
  // (same wire model family, same capability template) but use globally-unique
  // `google/<model>@gcp` selection keys (§C uniqueness invariant). They are
  // OPT-IN only (R2): `defaultTaskHints: []` so adding `gcp` never changes the
  // existing default task routing.
  {
    providerId: 'gcp',
    modelId: 'google/gemini-3.5-flash@gcp',
    label: 'Gemini 3.5 Flash (GCP)',
    reasoningTier: 'advanced',
    defaultTaskHints: [],
    capabilities: modelCapabilities('gcp', 'advanced', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    }),
  },
  {
    providerId: 'gcp',
    modelId: 'google/gemini-3.1-flash-lite@gcp',
    label: 'Gemini 3.1 Flash Lite (GCP)',
    reasoningTier: 'standard',
    defaultTaskHints: [],
    capabilities: modelCapabilities('gcp', 'standard', {
      vision: true,
      reasoning: { supportedEfforts: ['low', 'medium', 'high'] },
    }),
  },
  {
    providerId: 'gcp',
    modelId: 'anthropic/claude-sonnet-4-6@gcp',
    label: 'Claude Sonnet 4.6 (GCP)',
    reasoningTier: 'advanced',
    defaultTaskHints: [],
    capabilities: modelCapabilities('anthropic', 'advanced', { vision: true }),
  },
  {
    providerId: 'gcp',
    modelId: 'anthropic/claude-opus-4-6@gcp',
    label: 'Claude Opus 4.6 (GCP)',
    reasoningTier: 'advanced',
    defaultTaskHints: [],
    capabilities: modelCapabilities('anthropic', 'advanced', { vision: true }),
  },
  // NOTE: the `local` provider is declared (provider profile above) and wired in
  // the api runtime (LocalProviderRuntime -> the host sidecar), but no static
  // model profile is advertised here yet. The sidecar serves `laneformer-2b-it`
  // directly when selected; advertising it in the static catalog (with capability
  // + streaming-normalization fixtures) is a follow-up so this change stays
  // scoped to the provider surface and does not touch the runtime stream path.
  {
    providerId: 'muse',
    modelId: 'muse-spark-1.3',
    label: 'Muse Spark 1.3',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: museModelCapabilities('muse-spark-1.3'),
  },
  {
    // Discounted contributor tier (content may improve the product).
    // Tier is an option; the gateway default is contributor (BR75-Q3).
    providerId: 'muse',
    modelId: 'muse-spark-1.3-contributor',
    label: 'Muse Spark 1.3 Contributor',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: museModelCapabilities('muse-spark-1.3-contributor'),
  },
  {
    // Owner request 2026-10-13: `muse-wonder-1.0` is the exact model id from
    // the local Muse CLI config (`~/.config/muse/settings.json` model).
    providerId: 'muse',
    modelId: 'muse-wonder-1.0',
    label: 'Muse Wonder',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: museModelCapabilities('muse-wonder-1.0'),
  },
  {
    providerId: 'muse',
    modelId: 'muse-ember-1.0',
    label: 'Muse Ember',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...museModelCapabilities('muse-ember-1.0'),
      contextWindowTokens: 1_000_000,

    },
  },
  {
    // Owner request 2026-12-10: `muse-ember-1.1` is listed (visible) next to
    // muse-ember-1.0 in the local Muse provider catalog cache (schema 3,
    // `provider_catalog`, profile `tbh`) with the same context limit and the
    // same effort variants; muse-ember-1.0 stays a valid id.
    providerId: 'muse',
    modelId: 'muse-ember-1.1',
    label: 'Muse Ember 1.1',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: {
      ...museModelCapabilities('muse-ember-1.1'),
      contextWindowTokens: 1_000_000,
    },
  },
  {
    // Owner request 2026-10-13, id corrected 2026-10-14 against the local
    // Muse provider catalog: Full tier id is `muse-wonder-full-1.0`.
    providerId: 'muse',
    modelId: 'muse-wonder-full-1.0',
    label: 'Muse Wonder Full',
    reasoningTier: 'advanced',
    defaultTaskHints: ['chat', 'structured', 'summary'],
    capabilities: museModelCapabilities('muse-wonder-full-1.0'),
  },
] as const satisfies readonly ModelProfile[];

export const providerCapabilityMatrix = providerProfiles;

export const modelCapabilityMatrix = modelProfiles;

export const listProviderProfiles = (): readonly ProviderDescriptor[] => {
  return providerIds.map((providerId) => providerProfiles[providerId]);
};

export const listModelProfiles = (): readonly ModelProfile[] => {
  return modelProfiles;
};

export const listModelProfilesByProvider = (
  providerId: ProviderId,
): readonly ModelProfile[] => {
  return modelProfiles.filter((model) => model.providerId === providerId);
};

export const getProviderProfile = (
  providerId: ProviderId,
): ProviderDescriptor => {
  return providerProfiles[providerId];
};

export const getModelProfile = (
  providerId: ProviderId,
  modelId: ModelId,
): ModelProfile | null => {
  return (
    modelProfiles.find(
      (model) => model.providerId === providerId && model.modelId === modelId,
    ) ?? null
  );
};

export { getModelSpeechCapabilities } from './speech/catalog.js';
