import { modelProfiles } from './catalog.js';

export interface TargetMapping {
  readonly providerId: string;
  readonly transportProviderId: string;
  readonly model: string;
  readonly effort?: string;
}

export interface LaunchAliasDefinition extends TargetMapping {
  readonly alias: string;
}

export interface TargetRouteDescription extends TargetMapping {
  readonly requestedId: string;
  readonly kind: 'faithful' | 'alias';
}

export type ModelTargetResolver = (model: string) => TargetMapping | undefined;
export type ModelTargetCandidatesResolver = (
  model: string,
) => readonly TargetMapping[];

export const defineLaunchAliases = (
  definitions: readonly LaunchAliasDefinition[],
): Readonly<Record<string, TargetMapping>> => Object.fromEntries(
  definitions.map(({ alias, ...target }) => [alias, target]),
);

export const MUSE_CONTRIBUTOR_MODEL = 'muse-spark-1.3-contributor';

/**
 * Vibe CLI wire API name (spec §16.8, UAT `904e8d8f3`). Vibe `2.26.1` sends
 * its internal API name, not the display alias. This pinned gateway
 * compatibility alias serves the existing `mistral-medium-3.5` catalog target
 * over `mistral-vibe`; it is not a new model profile, pricing row, or
 * equivalence member. Update the pinned Vibe fixture in the same change when
 * the wire name or target changes.
 */
export const VIBE_CLI_WIRE_MODEL = 'mistral-vibe-cli-latest';

/**
 * Stable public aliases for the Mistral-hosted flash models (owner request
 * 2026-12-01). Each alias dereferences to the serving wire id in
 * `normalizeExactModelId`, so the strict (non-equivalent) resolvers accept it
 * exactly like `VIBE_CLI_WIRE_MODEL`; an effort suffix stays a routing
 * control (`glm-5.3-flash-high` dereferences like the bare alias). The wire
 * ids stay independently routable and provider-faithful.
 */
export const GLM_FLASH_ALIAS = 'glm-5.3-flash';
export const DEEPSEEK_FLASH_ALIAS = 'deepseek-4.1-flash';

/**
 * Dated aliases for the native Mistral 5 fast tiers (owner request
 * 2026-12-18), listed by api.mistral.ai/v1/models next to the canonical
 * `mistral-5-flash` / `mistral-5-nano` ids. Same dereference contract as
 * the flash aliases above (effort suffix stays a routing control).
 */
export const MISTRAL_5_FLASH_DATED_ALIAS = 'mistral-5-0-flash';
export const MISTRAL_5_NANO_DATED_ALIAS = 'mistral-5-0-nano';

/**
 * Cloud Code catalogue alias for Gemini 4 Helium (owner request 2026-12-19).
 * Google's direct Gemini API lists `models/gemini-4-helium`, while Cloud Code
 * `fetchAvailableModels` announces `gemini-helium-{low,medium,high,xhigh}`
 * without the `4-` generation segment. The alias dereferences to the canonical
 * `gemini-4-helium` profile in `normalizeExactModelId` (effort suffixes stay
 * routing controls).
 */
export const GEMINI_HELIUM_CLOUD_CODE_ALIAS = 'gemini-helium';

export const DEFAULT_TARGET_MAPPINGS: Readonly<Record<string, TargetMapping>> = {
  'muse-spark-1.3': {
    providerId: 'muse', transportProviderId: 'muse', model: 'muse-spark-1.3',
  },
  'muse-spark-1.3-contributor': {
    providerId: 'muse', transportProviderId: 'muse', model: MUSE_CONTRIBUTOR_MODEL,
  },
  'muse-wonder-1.0': {
    providerId: 'muse', transportProviderId: 'muse', model: 'muse-wonder-1.0',
  },
  'muse-wonder-full-1.0': {
    providerId: 'muse', transportProviderId: 'muse', model: 'muse-wonder-full-1.0',
  },
  'claude-sonnet-5': {
    providerId: 'anthropic', transportProviderId: 'claude-code', model: 'claude-sonnet-5',
  },
  'claude-opus-5': {
    providerId: 'anthropic', transportProviderId: 'claude-code', model: 'claude-opus-5',
  },
  'claude-opus-4-8': {
    providerId: 'anthropic', transportProviderId: 'claude-code', model: 'claude-opus-4-8',
  },
  'claude-fable-5': {
    providerId: 'anthropic', transportProviderId: 'claude-code', model: 'claude-fable-5',
  },
  'claude-fable-5-2': {
    providerId: 'anthropic', transportProviderId: 'claude-code', model: 'claude-fable-5-2',
  },
  'gpt-5.6-luna': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-5.6-luna',
  },
  'gpt-6-luna': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6-luna',
  },
  'gpt-5.6-sol': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-5.6-sol',
  },
  'gpt-6-sol': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6-sol',
  },
  'gpt-6.1-sol': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.1-sol',
  },
  'gpt-6.2-sol': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.2-sol',
  },
  'gpt-6-astra': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6-astra',
  },
  'gpt-6.2-astra': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.2-astra',
  },
  'gpt-6.3-astra': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.3-astra',
  },
  'gemini-3.7-flash': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.7-flash',
  },
  'gemini-3.8-flash': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.8-flash',
  },
  'gemini-4-argon': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-argon',
  },
  'gemini-4-hydrogen': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-hydrogen',
  },
  'gemini-4-helium': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-helium',
  },
  [GEMINI_HELIUM_CLOUD_CODE_ALIAS]: {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-helium',
  },
  'gemini-4-neon': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-neon',
  },
  'gemini-4-carbon': {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-carbon',
  },
  'gpt-5.6-terra': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-5.6-terra',
  },
  'gpt-6.1-terra': {
    providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.1-terra',
  },
  // Mistral Vibe faithful routes: these models are served on api.mistral.ai by
  // the plan-billed `mistral-vibe` account transport. `mistral-medium-3.5` is
  // the Vibe CLI default alias — the static mapping pins its faithful
  // transport (catalog-profile recognition alone would also resolve it, so
  // this entry preserves the historical combined mapping/catalog gap fix).
  'mistral-medium-3.5': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-medium-3.5',
  },
  // Pinned Vibe CLI wire alias (spec §16.8): the single definition of the
  // `mistral-vibe-cli-latest` compatibility alias, referencing the canonical
  // target above. All resolver variants consume it from this table.
  [VIBE_CLI_WIRE_MODEL]: {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-medium-3.5',
  },
  'mistral-large-4': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-large-4',
  },
  'zai-glm-5-3': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'zai-glm-5-3',
  },
  // Mistral-hosted flash fleet (owner request 2026-12-01): GLM 5.3 Flash and
  // DeepSeek 4.1 Flash serve on api.mistral.ai over the plan-billed
  // `mistral-vibe` account transport like the rest of the Mistral fleet.
  // Faithful wire-id routes plus the stable public aliases that dereference
  // to them.
  'zai-glm-5-3-flash': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'zai-glm-5-3-flash',
  },
  [GLM_FLASH_ALIAS]: {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'zai-glm-5-3-flash',
  },
  'deepseek-v4-1-flash-1017': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'deepseek-v4-1-flash-1017',
  },
  [DEEPSEEK_FLASH_ALIAS]: {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'deepseek-v4-1-flash-1017',
  },
  // Native Mistral 5 fast tiers (owner request 2026-12-18): faithful wire-id
  // routes on the plan-billed `mistral-vibe` account transport plus the
  // dated aliases that dereference to them.
  'mistral-5-flash': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-5-flash',
  },
  [MISTRAL_5_FLASH_DATED_ALIAS]: {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-5-flash',
  },
  'mistral-5-nano': {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-5-nano',
  },
  [MISTRAL_5_NANO_DATED_ALIAS]: {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: 'mistral-5-nano',
  },
};

export interface StandardRouteDefinition {
  readonly requestedId: string;
  readonly codexModel: string;
  readonly cloudModel: string;
  readonly effort?: string;
  /** Codex-candidate effort override; defaults to the route effort. */
  readonly codexEffort?: string;
  /** Cloud-candidate effort override; defaults to the route effort. */
  readonly cloudEffort?: string;
}

/**
 * Muse serving model per launch alias (owner request 2026-10-15, Artificial
 * Analysis Intelligence Index, source artificialanalysis.ai/leaderboards/models,
 * read 2026-10-15: Claude Opus 5.5 max 58 / xhigh 56 / high 54 / medium 51 /
 * low 42; Sonnet 5.5 max 56 / xhigh 52 / high 47 / medium 41 / low 36;
 * Gemini 4 Argon high 53 (low/medium unpublished); Gemini 3.8 Flash high 41 /
 * medium 40 / low 33; Muse Wonder Full max 56; Muse Wonder max 52;
 * Muse Spark 1.3 max 48 / xhigh 45). Wonder Full serves the top Opus 5.5 and
 * Sonnet 5.5 rows, Wonder serves the mid Opus 5.5 rows and Sonnet 5.5 xhigh,
 * Spark keeps the remaining Sonnet 5.5 and low rows.
 * No `-contributor` Wonder variants exist in the catalog, so the Wonder slots
 * use the plain ids while the BR75-Q3 contributor tier default still applies
 * to Spark via MUSE_CONTRIBUTOR_MODEL. Aliases absent from this map keep the
 * Spark contributor. Efforts stay in MUSE_ROUTE_EFFORT (unchanged).
 */
export const MUSE_ROUTE_MODEL: Readonly<Record<string, string>> = {
  'claude-opus-5-5': 'muse-wonder-1.0',
  'claude-opus-5-6': 'muse-wonder-1.0',
  'claude-opus-5-5-high': 'muse-wonder-1.0',
  'claude-opus-5-6-high': 'muse-wonder-1.0',
  'claude-opus-5-5-xhigh': 'muse-wonder-full-1.0',
  'claude-opus-5-6-xhigh': 'muse-wonder-full-1.0',
  'claude-opus-5-5-max': 'muse-wonder-full-1.0',
  'claude-opus-5-6-max': 'muse-wonder-full-1.0',
  'claude-opus-5-5-medium': 'muse-wonder-1.0',
  'claude-opus-5-6-medium': 'muse-wonder-1.0',
  'claude-sonnet-5-5-xhigh': 'muse-wonder-1.0',
  'claude-sonnet-5-6-xhigh': 'muse-wonder-1.0',
  'claude-sonnet-5-5-max': 'muse-wonder-full-1.0',
  'claude-sonnet-5-6-max': 'muse-wonder-full-1.0',
  'claude-haiku-5-5-xhigh': 'muse-wonder-1.0',
  'claude-haiku-5-5-max': 'muse-wonder-full-1.0',
  // Owner mapping 2026-11-10: Fable 5.2 requests are served by Gemini 4
  // Carbon. No `-contributor` Carbon variant exists in the catalog, so the
  // mapped base/high/xhigh aliases carry no muse candidate (the profile
  // guard filters a non-muse serving model) and the cloud slot below serves
  // Carbon. The max/medium/low aliases keep the default contributor muse
  // candidate like every other unlisted alias.
  'claude-fable-5-2': 'gemini-4-carbon',
  'claude-fable-5-2-high': 'gemini-4-carbon',
  'claude-fable-5-2-xhigh': 'gemini-4-carbon',
};

/**
 * Muse insertion effort per launch alias (BR75-D1). Aliases absent from this
 * map get no muse candidate. Tier default is contributor (BR75-Q3).
 */
export const MUSE_ROUTE_EFFORT: Readonly<Record<string, string>> = {
  'claude-fable-5': 'max',
  'claude-fable-5-high': 'max',
  'claude-fable-5-xhigh': 'max',
  'claude-fable-5-max': 'max',
  'claude-fable-5-medium': 'high',
  'claude-fable-5-low': 'medium',
  'claude-fable-5-2': 'max',
  'claude-fable-5-2-high': 'max',
  'claude-fable-5-2-xhigh': 'max',
  'claude-fable-5-2-max': 'max',
  'claude-fable-5-2-medium': 'high',
  'claude-fable-5-2-low': 'medium',
  'claude-opus-5': 'high',
  'claude-opus-5-high': 'xhigh',
  'claude-opus-5-xhigh': 'xhigh',
  'claude-opus-5-max': 'max',
  'claude-opus-5-medium': 'high',
  'claude-opus-5-low': 'medium',
  'claude-opus-4-8': 'high',
  'claude-opus-4-8-xhigh': 'xhigh',
  'claude-opus-4-8-max': 'max',
  'claude-opus-4-8-medium': 'high',
  'claude-opus-4-8-low': 'medium',
  'claude-sonnet-5': 'high',
  'claude-sonnet-5-xhigh': 'max',
  'claude-sonnet-5-medium': 'high',
  'claude-sonnet-5-low': 'medium',
  'claude-sonnet-4-6': 'high',
  'claude-opus-5-5': 'high',
  'claude-opus-5-6': 'high',
  'claude-opus-5-5-high': 'xhigh',
  'claude-opus-5-6-high': 'xhigh',
  'claude-opus-5-5-xhigh': 'max',
  'claude-opus-5-6-xhigh': 'max',
  'claude-opus-5-5-max': 'max',
  'claude-opus-5-6-max': 'max',
  'claude-opus-5-5-medium': 'high',
  'claude-opus-5-6-medium': 'high',
  'claude-opus-5-5-low': 'medium',
  'claude-opus-5-6-low': 'medium',
  'claude-sonnet-5-5': 'high',
  'claude-sonnet-5-6': 'high',
  'claude-sonnet-5-5-high': 'xhigh',
  'claude-sonnet-5-6-high': 'xhigh',
  'claude-sonnet-5-5-xhigh': 'max',
  'claude-sonnet-5-6-xhigh': 'max',
  'claude-sonnet-5-5-max': 'max',
  'claude-sonnet-5-6-max': 'max',
  'claude-sonnet-5-5-medium': 'high',
  'claude-sonnet-5-6-medium': 'high',
  'claude-sonnet-5-5-low': 'medium',
  'claude-sonnet-5-6-low': 'medium',
  'claude-haiku-5-5': 'high',
  'claude-haiku-5-5-high': 'xhigh',
  'claude-haiku-5-5-xhigh': 'max',
  'claude-haiku-5-5-max': 'max',
  'claude-haiku-5-5-medium': 'high',
  'claude-haiku-5-5-low': 'medium',
};

/**
 * Integrator-configurable muse position (BR75-Q2). Default `after-claude`.
 * `claude-last` orders codex, muse, cloud, then faithful claude (S6).
 */
export type MusePosition = 'off' | 'after-claude' | 'first' | 'claude-last';

export const DEFAULT_MUSE_POSITION: MusePosition = 'after-claude';

/**
 * GLM 5.3 supplemental fallback effort per launch alias (owner decisions
 * 2026-10-07 and 2026-10-08, Artificial Analysis Intelligence Index:
 * GLM-5.3 (Max) = 45 = Claude Opus 5 (Medium)). The Claude 5.5 and Fable 5.2
 * families mirror the requested effort at +1 rung on the native low/high/max
 * ladder (base/low/medium -> high; high/xhigh/max -> max); the Opus 5 and
 * Opus 4.8 families keep the measured GLM-5.3 (Max) configuration.
 * Aliases absent from this map get no GLM candidate. The candidate is the
 * LAST fallback, after Codex and Cloud Code (mistral-vibe transport).
 */
export const GLM_ROUTE_EFFORT: Readonly<Record<string, string>> = {
  'claude-opus-5': 'max',
  'claude-opus-5-high': 'max',
  'claude-opus-5-xhigh': 'max',
  'claude-opus-5-max': 'max',
  'claude-opus-4-8': 'max',
  'claude-opus-4-8-xhigh': 'max',
  'claude-opus-4-8-max': 'max',
  // Claude 5.5 and Fable 5.2 families (owner decision 2026-10-08): GLM 5.3
  // mirrors the requested effort at +1 rung on its native low/high/max
  // ladder (base/low/medium -> high; high/xhigh/max -> max).
  'claude-opus-5-5': 'high',
  'claude-opus-5-6': 'high',
  'claude-opus-5-5-low': 'high',
  'claude-opus-5-6-low': 'high',
  'claude-opus-5-5-medium': 'high',
  'claude-opus-5-6-medium': 'high',
  'claude-opus-5-5-high': 'max',
  'claude-opus-5-6-high': 'max',
  'claude-opus-5-5-xhigh': 'max',
  'claude-opus-5-6-xhigh': 'max',
  'claude-opus-5-5-max': 'max',
  'claude-opus-5-6-max': 'max',
  'claude-sonnet-5-5': 'high',
  'claude-sonnet-5-6': 'high',
  'claude-sonnet-5-5-low': 'high',
  'claude-sonnet-5-6-low': 'high',
  'claude-sonnet-5-5-medium': 'high',
  'claude-sonnet-5-6-medium': 'high',
  'claude-sonnet-5-5-high': 'max',
  'claude-sonnet-5-6-high': 'max',
  'claude-sonnet-5-5-xhigh': 'max',
  'claude-sonnet-5-6-xhigh': 'max',
  'claude-sonnet-5-5-max': 'max',
  'claude-sonnet-5-6-max': 'max',
  'claude-fable-5-2': 'high',
  'claude-fable-5-2-low': 'high',
  'claude-fable-5-2-medium': 'high',
  'claude-fable-5-2-high': 'max',
  'claude-fable-5-2-xhigh': 'max',
  'claude-fable-5-2-max': 'max',
  'claude-haiku-5-5': 'high',
  'claude-haiku-5-5-low': 'high',
  'claude-haiku-5-5-medium': 'high',
  'claude-haiku-5-5-high': 'max',
  'claude-haiku-5-5-xhigh': 'max',
  'claude-haiku-5-5-max': 'max',
};

export const GLM_FALLBACK_MODEL = 'zai-glm-5-3';

// Codex slot policy (owner mapping 2026-11-18): base rows use medium, then 1:1 up to the model's top effort.
// Cloud slot policy (owner mapping 2026-11-18): base rows use medium, then 1:1 up to the model's top effort; Neon and Hydrogen use xhigh for xhigh and max; Carbon uses high for high, xhigh and max. Argon stays in the catalog as an available model but serves none of the rows below.
export const STANDARD_ROUTE_DEFINITIONS: readonly StandardRouteDefinition[] = [
  { requestedId: 'claude-opus-5', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-high', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'high', codexEffort: 'xhigh', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-xhigh', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'xhigh', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-max', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'max', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-medium', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'medium', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-low', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'low', codexEffort: 'medium', cloudEffort: 'high' },
  { requestedId: 'claude-opus-4-8', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-opus-4-8-xhigh', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'xhigh', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-opus-4-8-max', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'max', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-opus-4-8-medium', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'medium', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-opus-4-8-low', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'low', codexEffort: 'medium', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-5', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-5-xhigh', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'xhigh', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-5-medium', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'medium', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-5-low', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'low', codexEffort: 'medium', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-4-6', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-high', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'high', codexEffort: 'xhigh', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-xhigh', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'xhigh', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-max', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'max', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-medium', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'medium', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-low', codexModel: 'gpt-6.1-sol', cloudModel: 'gemini-3.8-flash', effort: 'low', codexEffort: 'medium', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-2', codexModel: 'gpt-6.2-astra', cloudModel: 'gemini-4-carbon', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-fable-5-2-high', codexModel: 'gpt-6.2-astra', cloudModel: 'gemini-4-carbon', effort: 'high', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-2-xhigh', codexModel: 'gpt-6.2-astra', cloudModel: 'gemini-4-carbon', effort: 'xhigh', codexEffort: 'xhigh', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-2-max', codexModel: 'gpt-6.2-astra', cloudModel: 'gemini-4-carbon', effort: 'max', codexEffort: 'max', cloudEffort: 'high' },
  { requestedId: 'claude-fable-5-2-medium', codexModel: 'gpt-6.2-astra', cloudModel: 'gemini-4-carbon', effort: 'medium', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-fable-5-2-low', codexModel: 'gpt-6.2-astra', cloudModel: 'gemini-4-carbon', effort: 'low', codexEffort: 'low', cloudEffort: 'low' },
  { requestedId: 'claude-opus-5-5', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', codexEffort: 'high', cloudEffort: 'medium' },
  { requestedId: 'claude-opus-5-6', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', codexEffort: 'high', cloudEffort: 'medium' },
  { requestedId: 'claude-opus-5-5-high', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'high', codexEffort: 'xhigh', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-6-high', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'high', codexEffort: 'xhigh', cloudEffort: 'high' },
  { requestedId: 'claude-opus-5-5-xhigh', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'xhigh', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-opus-5-6-xhigh', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'xhigh', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-opus-5-5-max', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'max', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-opus-5-6-max', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'max', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-opus-5-5-medium', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'medium', codexEffort: 'high', cloudEffort: 'medium' },
  { requestedId: 'claude-opus-5-6-medium', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'medium', codexEffort: 'high', cloudEffort: 'medium' },
  { requestedId: 'claude-opus-5-5-low', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'low', codexEffort: 'medium', cloudEffort: 'low' },
  { requestedId: 'claude-opus-5-6-low', codexModel: 'gpt-6.2-sol', cloudModel: 'gemini-4-neon', effort: 'low', codexEffort: 'medium', cloudEffort: 'low' },
  { requestedId: 'claude-sonnet-5-5', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-sonnet-5-6', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-sonnet-5-5-high', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'high', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-5-6-high', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'high', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-sonnet-5-5-xhigh', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'xhigh', codexEffort: 'xhigh', cloudEffort: 'xhigh' },
  { requestedId: 'claude-sonnet-5-6-xhigh', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'xhigh', codexEffort: 'xhigh', cloudEffort: 'xhigh' },
  { requestedId: 'claude-sonnet-5-5-max', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'max', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-sonnet-5-6-max', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'max', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-sonnet-5-5-medium', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'medium', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-sonnet-5-6-medium', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'medium', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-sonnet-5-5-low', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'low', codexEffort: 'low', cloudEffort: 'low' },
  { requestedId: 'claude-sonnet-5-6-low', codexModel: 'gpt-6.1-terra', cloudModel: 'gemini-4-hydrogen', effort: 'low', codexEffort: 'low', cloudEffort: 'low' },
  { requestedId: 'claude-haiku-5-5', codexModel: 'gpt-6-luna', cloudModel: 'gemini-4-hydrogen', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-haiku-5-5-high', codexModel: 'gpt-6-luna', cloudModel: 'gemini-4-hydrogen', effort: 'high', codexEffort: 'high', cloudEffort: 'high' },
  { requestedId: 'claude-haiku-5-5-xhigh', codexModel: 'gpt-6-luna', cloudModel: 'gemini-4-hydrogen', effort: 'xhigh', codexEffort: 'xhigh', cloudEffort: 'xhigh' },
  { requestedId: 'claude-haiku-5-5-max', codexModel: 'gpt-6-luna', cloudModel: 'gemini-4-hydrogen', effort: 'max', codexEffort: 'max', cloudEffort: 'xhigh' },
  { requestedId: 'claude-haiku-5-5-medium', codexModel: 'gpt-6-luna', cloudModel: 'gemini-4-hydrogen', effort: 'medium', codexEffort: 'medium', cloudEffort: 'medium' },
  { requestedId: 'claude-haiku-5-5-low', codexModel: 'gpt-6-luna', cloudModel: 'gemini-4-hydrogen', effort: 'low', codexEffort: 'low', cloudEffort: 'low' },
];

const ANTHROPIC_FAITHFUL_TRANSPORT_PROVIDERS: readonly string[] = ['claude-code'];

/**
 * Owner rule (absolute): the bare Claude 5.5 ids stay gateway aliases on
 * every surface. Their launch-alias rows in `STANDARD_ROUTE_DEFINITIONS`
 * route to Muse -> Codex -> Cloud Code -> GLM without auto-injecting a
 * faithful Anthropic target. The real Claude 5.5 models stay reachable only
 * through an explicit `anthropic:` / `claude-code` qualified request on the
 * claude-code seat (e.g. `anthropic:claude-opus-5-5` via `LlmMesh` or
 * `ClaudeCodeRuntimeClient`), never through `ANTHROPIC_API_KEY` or any
 * other Anthropic credential and never as a fallback. Opus and Sonnet 5.6
 * follow the same alias-only contract as their 5.5 counterparts.
 */
export const GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS: ReadonlySet<string> = new Set([
  'claude-opus-5-5',
  'claude-opus-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
]);

/** True for a bare or effort-suffixed alias-only Claude id. */
export const isGatewayAliasOnlyClaudeModelId = (modelId: string): boolean =>
  GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS.has(
    modelId.replace(/-(?:high|xhigh|max|medium|low)$/, ''),
  );

const CLAUDE_SUCCESSION_MAP: Readonly<Record<string, string>> = {
  // RATIFICATION PENDING (owner decision not yet traced; see PR body):
  // model succession from api/src/services/model-selection-legacy.ts:
  // claude-sonnet-4-6 -> claude-sonnet-5
  'claude-sonnet-4-6': 'claude-sonnet-5',
};

const isFaithfulAnthropicTransport = (transportProviderId: string | undefined): boolean => (
  transportProviderId
    ? ANTHROPIC_FAITHFUL_TRANSPORT_PROVIDERS.includes(transportProviderId)
    : false
);

const codexTarget = (model: string, effort?: string): TargetMapping => ({
  providerId: 'openai', transportProviderId: 'codex', model,
  ...(effort ? { effort } : {}),
});

const claudeTarget = (model: string, effort?: string): TargetMapping => ({
  providerId: 'anthropic', transportProviderId: 'claude-code', model,
  ...(effort ? { effort } : {}),
});

const faithfulClaudeModel = (requestedId: string): string =>
  requestedId.replace(/-(?:high|xhigh|max|medium|low)$/, '');

const CLOUD_CODE_CAPABILITY_SOURCE_BY_MODEL: Readonly<
  Record<string, readonly [string, string]>
> = {
  'claude-opus-4-6-thinking': ['anthropic', 'claude-opus-4-8'],
  'gemini-3.6-flash': ['gemini', 'gemini-3.7-flash'],
  'gemini-3.1-pro': ['gemini', 'gemini-3.7-flash'],
};

export const resolveTargetCapabilitySource = (target: TargetMapping): TargetMapping => {
  const source = target.transportProviderId === 'cloud-code'
    ? CLOUD_CODE_CAPABILITY_SOURCE_BY_MODEL[target.model] : undefined;
  return source ? { ...target, providerId: source[0], model: source[1] } : target;
};

const hasModelProfile = (target: Pick<TargetMapping, 'providerId' | 'model'>): boolean =>
  modelProfiles.some(
    (profile) =>
      profile.providerId === target.providerId && profile.modelId === target.model,
  );

const hasFaithfulAnthropicProfile = (target: {
  readonly providerId: string;
  readonly transportProviderId?: string;
  readonly model: string;
}): boolean =>
  target.providerId === 'anthropic'
  && isFaithfulAnthropicTransport(target.transportProviderId)
  && hasModelProfile(target);

const resolveFaithfulAnthropicTarget = (
  requestedId: string,
  effort?: string,
): TargetMapping | undefined => {
  let faithfulModel = faithfulClaudeModel(requestedId);
  if (GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS.has(faithfulModel)) return undefined;
  const seen = new Set<string>();

  while (!seen.has(faithfulModel)) {
    seen.add(faithfulModel);
    const candidate = claudeTarget(faithfulModel, effort);
    if (hasFaithfulAnthropicProfile(candidate)) return candidate;
    const successor = CLAUDE_SUCCESSION_MAP[faithfulModel];
    if (!successor) break;
    faithfulModel = successor;
  }
  return undefined;
};

const firstTargetThatResolvesProfile = (
  targets: readonly TargetMapping[],
): TargetMapping =>
  targets.find((target) => hasModelProfile(target)) ?? targets[0]!;

const museTarget = (requestedId: string): TargetMapping | undefined => {
  const effort = MUSE_ROUTE_EFFORT[requestedId];
  if (!effort) return undefined;
  const model = MUSE_ROUTE_MODEL[requestedId] ?? MUSE_CONTRIBUTOR_MODEL;
  const candidate: TargetMapping = {
    providerId: 'muse', transportProviderId: 'muse', model, effort,
  };
  return hasModelProfile(candidate) ? candidate : undefined;
};

const glmTarget = (requestedId: string): TargetMapping | undefined => {
  const effort = GLM_ROUTE_EFFORT[requestedId];
  if (!effort) return undefined;
  const candidate: TargetMapping = {
    providerId: 'mistral', transportProviderId: 'mistral-vibe', model: GLM_FALLBACK_MODEL, effort,
  };
  return hasModelProfile(candidate) ? candidate : undefined;
};

/**
 * A launch alias is an explicit user-facing routing contract, not benchmark
 * equivalence evidence. A known Claude id must reach its Anthropic target
 * before the permitted Muse, Codex and Cloud Code fallbacks.
 */
const launchAliasTargetsFor = (
  definition: StandardRouteDefinition,
  musePosition: MusePosition = DEFAULT_MUSE_POSITION,
): readonly TargetMapping[] => {
  const { requestedId, codexModel, cloudModel, effort } = definition;
  const faithfulTarget = resolveFaithfulAnthropicTarget(requestedId, effort);
  const codexCandidate = codexTarget(
    codexModel, definition.codexEffort ?? effort,
  );
  const cloudEffort = definition.cloudEffort ?? effort;
  const cloudCandidate: TargetMapping = {
    providerId: 'gemini', transportProviderId: 'cloud-code', model: cloudModel,
    ...(cloudEffort ? { effort: cloudEffort } : {}),
  };
  const museCandidate = musePosition === 'off' ? undefined : museTarget(requestedId);
  // GLM 5.3 supplemental fallback: always LAST in the candidate chain, after
  // Codex and Cloud Code, in every musePosition ordering.
  const glmCandidate = glmTarget(requestedId);

  if (musePosition === 'first' && museCandidate) {
    return [
      museCandidate,
      ...(faithfulTarget ? [faithfulTarget] : []),
      codexCandidate,
      cloudCandidate,
      ...(glmCandidate ? [glmCandidate] : []),
    ];
  }
  if (musePosition === 'claude-last') {
    return [
      codexCandidate,
      ...(museCandidate ? [museCandidate] : []),
      cloudCandidate,
      ...(faithfulTarget ? [faithfulTarget] : []),
      ...(glmCandidate ? [glmCandidate] : []),
    ];
  }
  return [
    ...(faithfulTarget ? [faithfulTarget] : []),
    ...(museCandidate ? [museCandidate] : []),
    codexCandidate,
    cloudCandidate,
    ...(glmCandidate ? [glmCandidate] : []),
  ];
};

const buildLaunchAliasRouteMappings = (
  musePosition: MusePosition = DEFAULT_MUSE_POSITION,
): Readonly<Record<string, readonly TargetMapping[]>> => Object.fromEntries(
  STANDARD_ROUTE_DEFINITIONS.map((definition) => [
    definition.requestedId,
    launchAliasTargetsFor(definition, musePosition),
  ]),
);

export const LAUNCH_ALIAS_ROUTE_MAPPINGS: Readonly<
  Record<string, readonly TargetMapping[]>
> = buildLaunchAliasRouteMappings();

const launchAliasRouteMappingsByPosition = new Map<MusePosition, Readonly<
  Record<string, readonly TargetMapping[]>
>>([[DEFAULT_MUSE_POSITION, LAUNCH_ALIAS_ROUTE_MAPPINGS]]);

const launchAliasRouteMappingsFor = (
  musePosition: MusePosition = DEFAULT_MUSE_POSITION,
): Readonly<Record<string, readonly TargetMapping[]>> => {
  const cached = launchAliasRouteMappingsByPosition.get(musePosition);
  if (cached) return cached;
  const built = buildLaunchAliasRouteMappings(musePosition);
  launchAliasRouteMappingsByPosition.set(musePosition, built);
  return built;
};

export const CANONICAL_TARGET_ROUTE_MAPPINGS: Readonly<
  Record<string, readonly TargetMapping[]>
> = {
  ...Object.fromEntries(Object.entries(DEFAULT_TARGET_MAPPINGS).map(
    ([requestedId, target]) => [requestedId, [target]],
  )),
  ...Object.fromEntries(Object.entries(LAUNCH_ALIAS_ROUTE_MAPPINGS).map(
    ([requestedId, targets]) => [requestedId, targets],
  )),
};

export const LAUNCH_ALIAS_TARGET_MAPPINGS = Object.fromEntries(
  Object.entries(LAUNCH_ALIAS_ROUTE_MAPPINGS)
    .map(([requestedId, targets]) => [requestedId, firstTargetThatResolvesProfile(targets)]),
);

export const CANONICAL_TARGET_MAPPINGS: Readonly<Record<string, TargetMapping>> =
  Object.fromEntries(Object.entries(CANONICAL_TARGET_ROUTE_MAPPINGS)
    .map(([requestedId, targets]) => [requestedId, firstTargetThatResolvesProfile(targets)]),
  );

export const createStaticTargetResolver = (options: {
  readonly mappings: Readonly<Record<string, TargetMapping>>;
}): ModelTargetResolver => (model) => options.mappings[model];

export interface CanonicalTargetResolverOptions {
  /** Explicit library opt-in; gateway sessions additionally require a frozen mapping. */
  readonly allowEquivalentModels?: boolean;
  readonly musePosition?: MusePosition;
}

const canonicalTargetMappingsFor = (
  musePosition: MusePosition = DEFAULT_MUSE_POSITION,
): Readonly<Record<string, TargetMapping>> => {
  if (musePosition === DEFAULT_MUSE_POSITION) return CANONICAL_TARGET_MAPPINGS;
  // Static defaults (including the Vibe wire alias) stay eligible under every
  // muse position; only launch-alias candidate order varies by position.
  return {
    ...Object.fromEntries(Object.entries(DEFAULT_TARGET_MAPPINGS).map(
      ([requestedId, target]) => [requestedId, firstTargetThatResolvesProfile([target])],
    )),
    ...Object.fromEntries(
      Object.entries(launchAliasRouteMappingsFor(musePosition))
        .map(([requestedId, targets]) => [
          requestedId,
          firstTargetThatResolvesProfile(targets),
        ]),
    ),
  };
};

export const createCanonicalTargetResolver = (
  options: CanonicalTargetResolverOptions = {},
): ModelTargetResolver => {
  if (options.allowEquivalentModels === true) return createStaticTargetResolver({
    mappings: canonicalTargetMappingsFor(options.musePosition ?? DEFAULT_MUSE_POSITION),
  });
  const candidates = createCanonicalTargetCandidatesResolver(options);
  return (model) => candidates(model)[0];
};

/** Models kept in catalog for historical/native metadata but retired from routing. */
export const RETIRED_ROUTING_MODEL_IDS: ReadonlySet<string> = new Set([
  'claude-fable-5-1',
]);

const withoutEffortSuffix = (model: string): string =>
  model.replace(/-(?:low|medium|high|xhigh|max)$/, '');

export const isRetiredRoutingModelId = (model: string): boolean =>
  RETIRED_ROUTING_MODEL_IDS.has(model) || RETIRED_ROUTING_MODEL_IDS.has(withoutEffortSuffix(model));

/** Identity-only aliases preserve provider/model; effort suffixes are controls. */
export const normalizeExactModelId = (model: string): string => {
  if (isRetiredRoutingModelId(model)) return model;
  if (model === VIBE_CLI_WIRE_MODEL) return 'mistral-medium-3.5';
  // The flash aliases dereference on the suffix-stripped base, so an effort
  // suffix is a control exactly like on the wire ids.
  const base = withoutEffortSuffix(model);
  if (base === GLM_FLASH_ALIAS) return 'zai-glm-5-3-flash';
  if (base === DEEPSEEK_FLASH_ALIAS) return 'deepseek-v4-1-flash-1017';
  if (base === MISTRAL_5_FLASH_DATED_ALIAS) return 'mistral-5-flash';
  if (base === MISTRAL_5_NANO_DATED_ALIAS) return 'mistral-5-nano';
  if (base === GEMINI_HELIUM_CLOUD_CODE_ALIAS) return 'gemini-4-helium';
  if (modelProfiles.some((profile) => profile.modelId === model)) return model;
  return modelProfiles.some((profile) => profile.modelId === base)
    || STANDARD_ROUTE_DEFINITIONS.some((definition) => definition.requestedId === base)
    ? base
    : model;
};
export const isExactModelTarget = (requested: string, target: Pick<TargetMapping, 'providerId' | 'model'>): boolean => {
  const model = normalizeExactModelId(requested);
  const provider = modelProfiles.find((profile) => profile.modelId === model)?.providerId
    ?? (model.startsWith('claude-') ? 'anthropic' : undefined);
  return target.model === model && (!provider || target.providerId === provider);
};

export const createCanonicalTargetCandidatesResolver = (
  options: CanonicalTargetResolverOptions = {},
): ModelTargetCandidatesResolver => {
  const routeMappings = launchAliasRouteMappingsFor(
    options.musePosition ?? DEFAULT_MUSE_POSITION,
  );
  const merged: Readonly<Record<string, readonly TargetMapping[]>> = {
    ...Object.fromEntries(Object.entries(DEFAULT_TARGET_MAPPINGS).map(
      ([requestedId, target]) => [requestedId, [target]],
    )),
    ...Object.fromEntries(Object.entries(routeMappings).map(
      ([requestedId, targets]) => [requestedId, targets],
    )),
  };
  return (model) => {
    const targets = merged[model] ?? [];
    return options.allowEquivalentModels === true ? targets : targets.filter((target) => isExactModelTarget(model, target));
  };
};

export const describeTargetRoutes = (
  mappings: Readonly<Record<string, TargetMapping>>,
): readonly TargetRouteDescription[] => Object.entries(mappings)
  .map(([requestedId, target]) => ({
    requestedId,
    ...target,
    kind: requestedId === target.model ? 'faithful' as const : 'alias' as const,
  }))
  .sort((left, right) => left.requestedId.localeCompare(right.requestedId));

export const describeCanonicalTargetRoutes = (): readonly TargetRouteDescription[] =>
  Object.entries(CANONICAL_TARGET_ROUTE_MAPPINGS)
    .flatMap(([requestedId, targets]) => targets.map((target) => ({
      requestedId,
      ...target,
      kind: requestedId === target.model ? 'faithful' as const : 'alias' as const,
    })))
    .sort((left, right) => left.requestedId.localeCompare(right.requestedId)
    );
