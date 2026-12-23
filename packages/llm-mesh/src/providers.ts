export const providerIds = ['openai', 'gemini', 'anthropic', 'mistral', 'cohere', 'gcp', 'local', 'muse', 'typesafe'] as const;

export type ProviderId = (typeof providerIds)[number];

export type ProviderStatus = 'ready' | 'planned';

export type ProviderFamily = 'openai' | 'google' | 'anthropic' | 'mistral' | 'cohere' | 'meta' | 'typesafe';

export type ReasoningTier = 'none' | 'light' | 'standard' | 'advanced';

export type ModelTaskHint = 'chat' | 'structured' | 'summary' | 'doc';

export const knownModelIds = [
  'gpt-5.6-sol',
  'gpt-6-sol',
  'gpt-6.1-sol',
  'gpt-6.2-sol',
  'gpt-6-astra',
  'gpt-6.2-astra',
  'gpt-6.3-astra',
  'gpt-5.6-terra',
  'gpt-6.1-terra',
  'gpt-5.6-luna',
  'gpt-6-luna',
  'gpt-5.5',
  'gpt-5.4-nano',
  'gpt-4.1-nano',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-4-helium',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'claude-sonnet-5',
  'claude-sonnet-5-6',
  'claude-opus-5',
  'claude-opus-5-6',
  'claude-opus-4-8',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'mistral-small-2603',
  'magistral-medium-2509',
  // Mistral Large 4 ("Le Chonk", public preview 2026-10-06): 1.05T MoE, 52B
  // active, natively multimodal, 1M context. Served on api.mistral.ai via the
  // `mistral-vibe` account transport (plan-billed key) or MISTRAL_API_KEY.
  'mistral-large-4',
  'mistral-medium-3.5',
  // Z.ai GLM 5.3: third-party open-weight model hosted by Mistral (EU,
  // served without Mistral modifications), long-horizon coding/agentic.
  // Mistral wire id is `zai-glm-5-3` — NOT the bare Z.ai `glm-5.3`, keeping
  // the catalog key identical to the serving wire model.
  'zai-glm-5-3',
  // Z.ai GLM 5.3 Flash: fast tier of the Mistral-hosted GLM 5.3 family
  // (owner request 2026-12-01). Same wire-key-equals-catalog-key rule: the
  // Mistral model id is `zai-glm-5-3-flash`.
  'zai-glm-5-3-flash',
  // DeepSeek 4.1 Flash: Mistral-hosted fast reasoning model (owner request
  // 2026-12-01). Mistral wire id `deepseek-v4-1-flash-1017`, including the
  // upstream snapshot suffix; the catalog key stays identical to the wire.
  'deepseek-v4-1-flash-1017',
  // Mistral 5 Flash / Nano (owner request 2026-12-18): native Mistral 5 fast
  // tiers; catalog keys equal the api.mistral.ai wire ids. The dated aliases
  // `mistral-5-0-flash` / `mistral-5-0-nano` live in routing-targets.ts.
  'mistral-5-flash',
  'mistral-5-nano',
  'command-a-03-2025',
  'command-a-reasoning-08-2025',
  // GCP (Model Garden) catalog keys use the `{publisher}/{model}@gcp` scheme so
  // they are globally unique vs the bare AI-Studio `gemini` ids (HARD invariant —
  // the api `inferProviderFromModelId` helper returns null on a >1 catalog match,
  // which would silently mis-route a colliding id to the default provider).
  // (Provider id renamed vertex→gcp — user decision 2026-06-02, Vertex AI brand
  // retired; the endpoint host stays aiplatform.googleapis.com.)
  // ROUTING CONTRACT FOR api Lot 3: the catalog key is the selection key only.
  // The api dispatch strips it back to publisher=`google` + wire model
  // (`gemini-3.5-flash`) when building the GCP
  // `publishers/{publisher}/models/{model}` URL path; the `@gcp` qualifier is
  // what routes the id to provider `gcp`.
  'google/gemini-3.5-flash@gcp',
  'google/gemini-3.1-flash-lite@gcp',
  'anthropic/claude-sonnet-4-6@gcp',
  'anthropic/claude-opus-4-6@gcp',
  // Local provider: an OpenAI-compatible endpoint on the host (e.g. the
  // Laneformer 2B sidecar on 127.0.0.1:8089). The wire format is OpenAI; the
  // baseURL/transport is configured in the api/gateway layer (the package stays
  // transport-free). Multiple local models can be exposed under this provider.
  'laneformer-2b-it',
  // Meta Muse (Muse Code): `muse-spark-1.3` base + `-contributor` discounted
  // tier option (content may train product), plus `muse-wonder-1.0` /
  // `muse-wonder-full-1.0` (owner request 2026-10-13, id corrected
  // 2026-10-14 against the local Muse provider catalog). invoked via the
  // `muse` account transport (CLI login) or MUSE_API_KEY; wire/transport
  // lives in api/gateway.
  'muse-spark-1.3',
  'muse-spark-1.3-contributor',
  'muse-wonder-1.0',
  'muse-ember-1.0',
  'muse-ember-1.1',
  'muse-wonder-full-1.0',
] as const;

export type KnownModelId = (typeof knownModelIds)[number];

export type ModelId = KnownModelId | (string & {});

export type QualifiedModelId = `${ProviderId}:${string}`;

export const knownModelIdsByProvider = {
  openai: [
    'gpt-5.6-sol',
    'gpt-6-sol',
    'gpt-6.1-sol',
    'gpt-6.2-sol',
    'gpt-6-astra',
    'gpt-6.2-astra',
    'gpt-6.3-astra',
    'gpt-5.6-terra',
    'gpt-6.1-terra',
    'gpt-5.6-luna',
    'gpt-6-luna',
    'gpt-5.5',
    'gpt-5.4-nano',
    'gpt-4.1-nano',
  ],
  gemini: ['gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'],
  anthropic: ['claude-sonnet-5', 'claude-sonnet-5-6', 'claude-opus-5', 'claude-opus-5-6', 'claude-opus-4-8', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2'],
  mistral: ['mistral-small-2603', 'magistral-medium-2509', 'mistral-large-4', 'mistral-medium-3.5', 'zai-glm-5-3', 'zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017', 'mistral-5-flash', 'mistral-5-nano'],
  cohere: ['command-a-03-2025', 'command-a-reasoning-08-2025'],
  gcp: ['google/gemini-3.5-flash@gcp', 'google/gemini-3.1-flash-lite@gcp', 'anthropic/claude-sonnet-4-6@gcp', 'anthropic/claude-opus-4-6@gcp'],
  local: ['laneformer-2b-it'],
  muse: ['muse-spark-1.3', 'muse-spark-1.3-contributor', 'muse-wonder-1.0', 'muse-ember-1.0', 'muse-ember-1.1', 'muse-wonder-full-1.0'],
  typesafe: [],
} as const satisfies Record<ProviderId, readonly KnownModelId[]>;

export interface ModelReference {
  providerId: ProviderId;
  modelId: ModelId;
}

export const toQualifiedModelId = (model: ModelReference): QualifiedModelId => {
  return `${model.providerId}:${model.modelId}`;
};

// Antigravity unified gateway fleet. One Google account transport
// (transportProviderId `antigravity`) serves ALL of these models. Modelled as
// the account transport's model-allowlist rather than distinct mesh catalog
// ProviderIds: these are Antigravity-internal wire ids (not sentropic catalog
// selection keys), and minting new ProviderIds would ripple through every
// `satisfies Record<ProviderId, …>` map and the api adapter registration while
// risking the "listed ≠ callable" mis-routing trap. Kept as a plain constant so
// the transport can key its `modelIds` allowlist off it.
export const antigravityModelFleet = [
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'gemini-3-pro-high',
  'gemini-3-pro-low',
  'gpt-oss-120b-medium',
] as const;

export type AntigravityFleetModelId = (typeof antigravityModelFleet)[number];

export const isProviderId = (value: string): value is ProviderId => {
  return providerIds.includes(value as ProviderId);
};

export const isKnownModelId = (value: string): value is KnownModelId => {
  return knownModelIds.includes(value as KnownModelId);
};
