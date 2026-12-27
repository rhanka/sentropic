import { describe, expect, it, vi } from 'vitest';
import {
  type TargetMapping,
  createCanonicalTargetCandidatesResolver,
  createCanonicalTargetResolver,
  MUSE_ROUTE_MODEL,
  STANDARD_ROUTE_DEFINITIONS,
  CANONICAL_TARGET_MAPPINGS,
  describeCanonicalTargetRoutes,
  isExactModelTarget,
  normalizeExactModelId,
  LAUNCH_ALIAS_TARGET_MAPPINGS,
  LAUNCH_ALIAS_ROUTE_MAPPINGS,
  resolveTargetCapabilitySource,
} from '../src/routing-targets.js';
import { GeminiAdapter } from '../src/adapters.js';
import { modelProfiles } from '../src/catalog.js';
import { createLlmMesh } from '../src/mesh.js';
import { createProviderRegistry } from '../src/registry.js';

describe('explicitly selected canonical mapping tables', () => {
  const resolve = createCanonicalTargetResolver({ allowEquivalentModels: true });
  const resolveCandidates = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true });

  it.each(['gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6-luna'])('routes %s faithfully through Codex', (model) => {
    const target = { providerId: 'openai', transportProviderId: 'codex', model };
    expect(resolve(model)).toEqual(target);
    expect(resolveCandidates(model)).toEqual([target]);
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
    'routes the directly requested gpt-6.3-astra through Codex with %s',
    (effort) => {
      // Owner request: GPT-6.3-Astra is directly requestable on the same
      // OpenAI account transport as GPT-6.2-Astra. A faithful id carries no
      // target effort, so every rung of the ladder stays a generation control
      // on that one Codex target instead of rewriting the route.
      const target = {
        providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.3-astra',
      };
      expect(resolve('gpt-6.3-astra')).toEqual(target);
      expect(resolveCandidates('gpt-6.3-astra')).toEqual([target]);
      expect(isExactModelTarget('gpt-6.3-astra', target)).toBe(true);
      expect(resolveTargetCapabilitySource({ ...target, effort })).toEqual({ ...target, effort });
    },
  );

  it('lists gpt-6.3-astra as a faithful canonical route', () => {
    expect(describeCanonicalTargetRoutes()).toContainEqual({
      requestedId: 'gpt-6.3-astra',
      providerId: 'openai',
      transportProviderId: 'codex',
      model: 'gpt-6.3-astra',
      kind: 'faithful',
    });
  });

  it('keeps every claude-fable-5-2 Codex candidate on GPT-6.2-Astra', () => {
    for (const alias of [
      'claude-fable-5-2', 'claude-fable-5-2-high', 'claude-fable-5-2-xhigh',
      'claude-fable-5-2-max', 'claude-fable-5-2-medium', 'claude-fable-5-2-low',
    ]) {
      const codexCandidates = (LAUNCH_ALIAS_ROUTE_MAPPINGS[alias] ?? [])
        .filter((target) => target.transportProviderId === 'codex');
      expect(codexCandidates, alias).toHaveLength(1);
      expect(codexCandidates[0]?.model, alias).toBe('gpt-6.2-astra');
      expect(
        (LAUNCH_ALIAS_ROUTE_MAPPINGS[alias] ?? []).some((target) => target.model === 'gpt-6.3-astra'),
        alias,
      ).toBe(false);
    }
  });

  it('preserves GPT-6 Sol capabilities for GPT-6.1 Sol with its own effort list', () => {
    const base = modelProfiles.find((profile) => profile.modelId === 'gpt-6-sol');
    const added = modelProfiles.find((profile) => profile.modelId === 'gpt-6.1-sol');
    expect(base).toBeDefined();
    expect(added).toEqual({
      ...base,
      modelId: 'gpt-6.1-sol',
      label: 'GPT-6.1 Sol',
      capabilities: {
        ...base?.capabilities,
        reasoning: {
          ...base?.capabilities.reasoning,
          supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'medium',
        },
      },
    });
  });

  it('declares GPT-6.2 Sol with verified context window and supported reasoning efforts', () => {
    const profile = modelProfiles.find((candidate) => candidate.modelId === 'gpt-6.2-sol');
    expect(profile).toBeDefined();
    expect(profile).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-6.2-sol',
      label: 'GPT-6.2 Sol',
      reasoningTier: 'advanced',
      defaultTaskHints: ['chat', 'structured', 'summary'],
    });
    expect(profile?.capabilities.contextWindowTokens).toBe(1_050_000);
    expect(profile?.capabilities.maxOutputTokens).toBeUndefined();
    expect(profile?.capabilities.reasoning.supportedEfforts).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max',
    ]);
  });

  it('keeps Terra on 5.6 and excludes unverified GPT-6 Terra from all targets', () => {
    expect(resolve('gpt-6-terra')).toBeUndefined();
    expect(resolveCandidates('gpt-6-terra')).toEqual([]);
    expect(describeCanonicalTargetRoutes().some(({ model }) => model === 'gpt-6-terra')).toBe(false);
    expect(resolveCandidates('gpt-5.6-terra')).toEqual([{
      providerId: 'openai', transportProviderId: 'codex', model: 'gpt-5.6-terra',
    }]);
  });

  it.each([
    ['claude-opus-5', 'high'],
    ['claude-opus-5-high', 'xhigh'],
    ['claude-opus-5-xhigh', 'max'],
    ['claude-opus-5-max', 'max'],
    ['claude-opus-5-medium', 'high'],
    ['claude-opus-5-low', 'medium'],
    ['claude-opus-4-8', 'high'],
    ['claude-opus-4-8-xhigh', 'max'],
    ['claude-opus-4-8-max', 'max'],
    ['claude-opus-4-8-medium', 'high'],
    ['claude-opus-4-8-low', 'medium'],
    ['claude-sonnet-5', 'high'],
    ['claude-sonnet-5-xhigh', 'max'],
    ['claude-sonnet-5-medium', 'high'],
    ['claude-sonnet-5-low', 'medium'],
    ['claude-sonnet-4-6', 'high'],
    ['claude-fable-5', 'high'],
    ['claude-fable-5-high', 'xhigh'],
    ['claude-fable-5-xhigh', 'max'],
    ['claude-fable-5-max', 'max'],
    ['claude-fable-5-medium', 'high'],
    ['claude-fable-5-low', 'medium'],
  ])('routes %s through GPT-6.1 Sol at +1 effort rung', (alias, effort) => {
    expect(resolveCandidates(alias!).filter(({ transportProviderId }) => transportProviderId === 'codex'))
      .toEqual([{
        providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.1-sol',
        effort,
      }]);
  });

  it.each([
    ['claude-opus-5-5', 'high'],
    ['claude-opus-5-5-high', 'xhigh'],
    ['claude-opus-5-5-xhigh', 'max'],
    ['claude-opus-5-5-max', 'max'],
    ['claude-opus-5-5-medium', 'high'],
    ['claude-opus-5-5-low', 'medium'],
  ])('routes %s through GPT-6.2 Sol keeping the existing effort mapping', (alias, effort) => {
    expect(resolveCandidates(alias!).filter(({ transportProviderId }) => transportProviderId === 'codex'))
      .toEqual([{
        providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.2-sol',
        effort,
      }]);
  });
  const faithfulClaudeModel = (requestedId: string): string =>
    requestedId.replace(/-(?:high|xhigh|max|medium|low)$/, '');
  const hasModelProfile = (providerId: string, model: string): boolean =>
    modelProfiles.some((candidate) =>
      candidate.providerId === providerId && candidate.modelId === model);
  const faithfulAnthropicTargetFromCandidates = (
    candidates: readonly TargetMapping[],
  ): TargetMapping | undefined =>
    candidates.find((target) =>
      target.providerId === 'anthropic'
      && target.transportProviderId === 'claude-code'
      && hasModelProfile(target.providerId, target.model),
    );

  const expectedSelectionFirstTarget = (requestedId: string): TargetMapping => {
    const canonicalTargets = resolveCandidates(requestedId);
    if (canonicalTargets.length === 0) {
      const profile = modelProfiles.find((candidate) => candidate.modelId === requestedId);
      throw new Error(`No canonical target found for ${requestedId} (${String(profile?.providerId)})`);
    }

    const faithfulClaudeTarget = requestedId.startsWith('claude-')
      ? canonicalTargets.find((target) => (
        target.providerId === 'anthropic'
        && target.transportProviderId === 'claude-code'
        && hasModelProfile(target.providerId, target.model)
      ))
      : undefined;
    if (faithfulClaudeTarget &&
      hasModelProfile(faithfulClaudeTarget.providerId, faithfulClaudeTarget.model)) {
      return faithfulClaudeTarget;
    }

    return canonicalTargets[0]!;
  };

  it('keeps bare ids provider-faithful', () => {
    expect(resolve('claude-opus-5')).toEqual({
      providerId: 'anthropic',
      transportProviderId: 'claude-code',
      model: 'claude-opus-5',
    });
    expect(resolve('gemini-3.7-flash')).toEqual({
      providerId: 'gemini',
      transportProviderId: 'cloud-code',
      model: 'gemini-3.7-flash',
    });
    expect(resolve('gemini-3.8-flash')).toEqual({
      providerId: 'gemini',
      transportProviderId: 'cloud-code',
      model: 'gemini-3.8-flash',
    });
    expect(resolve('gemini-4-argon')).toEqual({
      providerId: 'gemini',
      transportProviderId: 'cloud-code',
      model: 'gemini-4-argon',
    });
    expect(resolve('gemini-4-carbon')).toEqual({
      providerId: 'gemini',
      transportProviderId: 'cloud-code',
      model: 'gemini-4-carbon',
    });
    expect(resolve('claude-fable-5-2')).toEqual({
      providerId: 'anthropic', transportProviderId: 'claude-code',
      model: 'claude-fable-5-2',
    });
    expect(resolve('gpt-6-astra')).toEqual({
      providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6-astra',
    });
  });

  it('resolves only RATIFICATION PENDING suffixed aliases', () => {
    expect(resolve('claude-opus-5-xhigh')).toEqual({
      providerId: 'anthropic',
      transportProviderId: 'claude-code',
      model: 'claude-opus-5',
      effort: 'xhigh',
    });
    expect(resolve('claude-opus-4-8-xhigh')).toEqual({
      providerId: 'anthropic',
      transportProviderId: 'claude-code',
      model: 'claude-opus-4-8',
      effort: 'xhigh',
    });
    expect(resolve('claude-sonnet-5-xhigh')).toEqual({
      providerId: 'anthropic',
      transportProviderId: 'claude-code',
      model: 'claude-sonnet-5',
      effort: 'xhigh',
    });
    expect(resolve('claude-opus-5-medium')).toEqual({
      providerId: 'anthropic',
      transportProviderId: 'claude-code',
      model: 'claude-opus-5',
      effort: 'medium',
    });
    expect(resolve('claude-fable-5-2-low')).toEqual({
      providerId: 'anthropic',
      transportProviderId: 'claude-code',
      model: 'claude-fable-5-2',
      effort: 'low',
    });
  });

  it('exposes RATIFICATION PENDING Codex and Cloud Code candidates for launch aliases', () => {
    expect(resolveCandidates('claude-opus-5-xhigh')).toEqual([
      {
        providerId: 'anthropic',
        transportProviderId: 'claude-code',
        model: 'claude-opus-5',
        effort: 'xhigh',
      },
      {
        providerId: 'muse',
        transportProviderId: 'muse',
        model: 'muse-spark-1.3-contributor',
        effort: 'xhigh',
      },
      {
        providerId: 'openai',
        transportProviderId: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'max',
      },
      {
        providerId: 'gemini',
        transportProviderId: 'cloud-code',
        model: 'gemini-3.8-flash',
        effort: 'high',
      },
      {
        providerId: 'mistral',
        transportProviderId: 'mistral-vibe',
        model: 'zai-glm-5-3',
        effort: 'max',
      },
    ]);
    expect(resolveCandidates('claude-sonnet-4-6')).toEqual([
      {
        providerId: 'anthropic',
        transportProviderId: 'claude-code',
        model: 'claude-sonnet-5',
      },
      {
        providerId: 'muse',
        transportProviderId: 'muse',
        model: 'muse-spark-1.3-contributor',
        effort: 'high',
      },
      {
        providerId: 'openai',
        transportProviderId: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
      },
      {
        providerId: 'gemini',
        transportProviderId: 'cloud-code',
        model: 'gemini-3.8-flash',
        effort: 'high',
      },
    ]);
    expect(resolveCandidates('claude-fable-5')).toEqual([
      {
        providerId: 'anthropic',
        transportProviderId: 'claude-code',
        model: 'claude-fable-5',
      },
      {
        providerId: 'muse',
        transportProviderId: 'muse',
        model: 'muse-spark-1.3-contributor',
        effort: 'max',
      },
      {
        providerId: 'openai',
        transportProviderId: 'codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
      },
      {
        providerId: 'gemini',
        transportProviderId: 'cloud-code',
        model: 'gemini-3.8-flash',
        effort: 'high',
      },
    ]);
    expect(resolveCandidates('gpt-5.6-terra')).toEqual([
      {
        providerId: 'openai',
        transportProviderId: 'codex',
        model: 'gpt-5.6-terra',
      },
    ]);
  });

  it('keeps faithful Anthropic routes only when profile-backed and keeps canonical alias kind', () => {
    const aliases = [
      'claude-opus-5', 'claude-opus-5-high', 'claude-opus-5-xhigh',
      'claude-opus-5-max', 'claude-opus-5-medium', 'claude-opus-5-low',
      'claude-opus-4-8', 'claude-opus-4-8-xhigh', 'claude-opus-4-8-max',
      'claude-opus-4-8-medium', 'claude-opus-4-8-low',
      'claude-sonnet-5', 'claude-sonnet-5-xhigh', 'claude-sonnet-5-medium',
      'claude-sonnet-5-low', 'claude-sonnet-4-6',
      'claude-fable-5', 'claude-fable-5-high', 'claude-fable-5-xhigh',
      'claude-fable-5-max', 'claude-fable-5-medium', 'claude-fable-5-low',
      'claude-fable-5-2', 'claude-fable-5-2-high', 'claude-fable-5-2-xhigh',
      'claude-fable-5-2-max', 'claude-fable-5-2-medium', 'claude-fable-5-2-low',
      'claude-opus-5-5', 'claude-opus-5-5-high', 'claude-opus-5-5-xhigh',
      'claude-opus-5-5-max', 'claude-opus-5-5-medium', 'claude-opus-5-5-low',
      'claude-sonnet-5-5', 'claude-sonnet-5-5-high', 'claude-sonnet-5-5-xhigh',
      'claude-sonnet-5-5-max', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-low',
      'claude-haiku-5-5', 'claude-haiku-5-5-high', 'claude-haiku-5-5-xhigh',
      'claude-haiku-5-5-max', 'claude-haiku-5-5-medium', 'claude-haiku-5-5-low',
    ];

    const descriptions = describeCanonicalTargetRoutes();
    for (const alias of aliases) {
      const candidates = resolveCandidates(alias);
      const faithfulTarget = faithfulAnthropicTargetFromCandidates(candidates);
      const expectedPrimary = faithfulTarget ? {
        providerId: 'anthropic',
        transportProviderId: 'claude-code',
      } : {
        providerId: candidates[0]!.providerId,
        transportProviderId: candidates[0]!.transportProviderId,
      };
      const expectedPrimaryModel = candidates[0]?.model ?? '';
      expect(candidates[0]).toMatchObject(expectedPrimary);
      const definition = STANDARD_ROUTE_DEFINITIONS.find(
        (entry) => entry.requestedId === alias,
      );
      expect(candidates).toContainEqual(expect.objectContaining({
        providerId: 'gemini', transportProviderId: 'cloud-code', model: definition?.cloudModel,
      }));
      expect(descriptions.find((route) => route.requestedId === alias))
        .toMatchObject({
          ...expectedPrimary,
          kind: faithfulTarget && alias === expectedPrimaryModel
            ? 'faithful' as const : 'alias' as const,
        });
    }
  });

  it('ensures every launch alias except the 5.5 and 5.6 families has a faithful Anthropic transport target', () => {
    for (const definition of STANDARD_ROUTE_DEFINITIONS) {
      const candidates = resolveCandidates(definition.requestedId);
      const faithfulTarget = faithfulAnthropicTargetFromCandidates(candidates);
      if (definition.requestedId === 'claude-opus-5-5'
        || definition.requestedId.startsWith('claude-opus-5-5-')
        || definition.requestedId === 'claude-sonnet-5-5'
        || definition.requestedId.startsWith('claude-sonnet-5-5-')
        || definition.requestedId === 'claude-opus-5-6'
        || definition.requestedId.startsWith('claude-opus-5-6-')
        || definition.requestedId === 'claude-sonnet-5-6'
        || definition.requestedId.startsWith('claude-sonnet-5-6-')
        || definition.requestedId === 'claude-haiku-5-5'
        || definition.requestedId.startsWith('claude-haiku-5-5-')) {
        expect(faithfulTarget).toBeUndefined();
      } else {
        expect(faithfulTarget).toBeDefined();
        expect(faithfulTarget).toMatchObject({
          providerId: 'anthropic',
          transportProviderId: 'claude-code',
        });
      }
    }
  });

  it('serves every launch alias from any single enrolled transport', () => {
    // Owner mapping 2026-11-10: the Fable 5.2 base/high/xhigh aliases map to
    // Gemini 4 Carbon in MUSE_ROUTE_MODEL, which is not a Muse model, so
    // those aliases carry no muse candidate (filtered by the catalog profile
    // guard). The max/medium/low aliases keep the default contributor muse
    // candidate like every other unlisted alias. Every other alias keeps a
    // muse candidate.
    const carbonMapped = new Set([
      'claude-fable-5-2', 'claude-fable-5-2-high', 'claude-fable-5-2-xhigh',
    ]);
    for (const definition of STANDARD_ROUTE_DEFINITIONS) {
      const transports = resolveCandidates(definition.requestedId)
        .map((candidate) => candidate.transportProviderId);
      if (!carbonMapped.has(definition.requestedId)) {
        expect(transports).toContain('muse');
      }
      expect(transports).toContain('codex');
      expect(transports).toContain('cloud-code');
    }
  });

  it('preserves effort and never uses Flash Lite for standard aliases', () => {
    for (const [alias, primaryTarget] of Object.entries(LAUNCH_ALIAS_TARGET_MAPPINGS)) {
      const candidates = resolveCandidates(alias);
      expect(candidates[0]?.effort).toBe(primaryTarget.effort);
      expect(candidates.map((candidate) => candidate.model))
        .not.toContain('gemini-3.1-flash-lite');
    }
  });

  it('rejects all removed claude-fable-5-1 aliases as unroutable', () => {
    const exactResolve = createCanonicalTargetResolver();
    const exactCandidates = createCanonicalTargetCandidatesResolver();
    const descriptions = describeCanonicalTargetRoutes();
    for (const alias of [
      'claude-fable-5-1',
      'claude-fable-5-1-high',
      'claude-fable-5-1-xhigh',
      'claude-fable-5-1-max',
      'claude-fable-5-1-medium',
      'claude-fable-5-1-low',
    ]) {
      expect(resolve(alias), alias).toBeUndefined();
      expect(resolveCandidates(alias), alias).toEqual([]);
      expect(exactResolve(alias), alias).toBeUndefined();
      expect(exactCandidates(alias), alias).toEqual([]);
      expect(CANONICAL_TARGET_MAPPINGS[alias], alias).toBeUndefined();
      expect(LAUNCH_ALIAS_TARGET_MAPPINGS[alias], alias).toBeUndefined();
      expect(LAUNCH_ALIAS_ROUTE_MAPPINGS[alias], alias).toBeUndefined();
      expect(MUSE_ROUTE_MODEL[alias], alias).toBeUndefined();
      expect(STANDARD_ROUTE_DEFINITIONS.some((entry) => entry.requestedId === alias), alias).toBe(false);
      expect(descriptions.some((route) => route.requestedId === alias), alias).toBe(false);
    }
  });

  it('routes every Fable 5.2 fallback through Astra and Carbon', () => {
    // Owner mapping 2026-11-18: Fable 5.2 requests are served by GPT-6.2-Astra
    // on the codex slot and Gemini 4 Carbon on the cloud slot. The mapped
    // base/high/xhigh aliases carry no muse candidate (MUSE_ROUTE_MODEL pins
    // them to gemini-4-carbon, which the muse-candidate profile guard filters
    // out); max/medium/low keep the default contributor muse candidate like
    // every other unlisted alias.
    const museEffort: Readonly<Record<string, string>> = {
      max: 'max', medium: 'high', low: 'medium',
    };
    const codexEffort: Readonly<Record<string, string>> = {
      base: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', medium: 'medium', low: 'low',
    };
    const cloudEffort: Readonly<Record<string, string>> = {
      base: 'medium', high: 'high', xhigh: 'high', max: 'high', medium: 'medium', low: 'low',
    };
    for (const suffix of ['base', 'high', 'xhigh', 'max', 'medium', 'low'] as const) {
      const alias = suffix === 'base' ? 'claude-fable-5-2' : `claude-fable-5-2-${suffix}`;
      const candidates = resolveCandidates(alias);
      expect(candidates[0]).toEqual({
        providerId: 'anthropic', transportProviderId: 'claude-code',
        model: 'claude-fable-5-2', ...(suffix === 'base' ? {} : { effort: suffix }),
      });
      const codexIndex = suffix in museEffort ? 2 : 1;
      if (suffix in museEffort) {
        expect(candidates[1]).toEqual({
          providerId: 'muse', transportProviderId: 'muse',
          model: 'muse-spark-1.3-contributor', effort: museEffort[suffix],
        });
      } else {
        expect(candidates.some((target) => target.transportProviderId === 'muse'), alias).toBe(false);
      }
      expect(candidates[codexIndex]).toEqual({
        providerId: 'openai', transportProviderId: 'codex',
        model: 'gpt-6.2-astra', effort: codexEffort[suffix],
      });
      expect(candidates[codexIndex + 1]).toEqual({
        providerId: 'gemini', transportProviderId: 'cloud-code',
        model: 'gemini-4-carbon', effort: cloudEffort[suffix],
      });
      expect(candidates.at(-1)).toMatchObject({
        providerId: 'mistral', transportProviderId: 'mistral-vibe',
        model: 'zai-glm-5-3',
      });
    }
  });

  it('pins the Fable 5.2 gateway aliases to Gemini 4 Carbon', () => {
    expect(MUSE_ROUTE_MODEL['claude-fable-5-2']).toBe('gemini-4-carbon');
    expect(MUSE_ROUTE_MODEL['claude-fable-5-2-high']).toBe('gemini-4-carbon');
    expect(MUSE_ROUTE_MODEL['claude-fable-5-2-xhigh']).toBe('gemini-4-carbon');
  });

  it('routes every Fable 5 fallback through Sol 6.1 at +1 effort', () => {
    const plusOne: Readonly<Record<string, string>> = {
      base: 'high', high: 'xhigh', xhigh: 'max', max: 'max', medium: 'high', low: 'medium',
    };
    const museEffort: Readonly<Record<string, string>> = {
      base: 'max', high: 'max', xhigh: 'max', max: 'max', medium: 'high', low: 'medium',
    };
    for (const [suffix, codexEffort] of Object.entries(plusOne)) {
      const alias = suffix === 'base' ? 'claude-fable-5' : `claude-fable-5-${suffix}`;
      const candidates = resolveCandidates(alias);
      expect(candidates[1]).toEqual({
        providerId: 'muse', transportProviderId: 'muse',
        model: 'muse-spark-1.3-contributor', effort: museEffort[suffix],
      });
      expect(candidates[2]).toEqual({
        providerId: 'openai', transportProviderId: 'codex',
        model: 'gpt-6.1-sol', effort: codexEffort,
      });
      expect(candidates[3]).toEqual({
        providerId: 'gemini', transportProviderId: 'cloud-code',
        model: 'gemini-3.8-flash', effort: 'high',
      });
    }
  });

  it('routes Opus 5 base through Sol 6.1 high and high/xhigh at +1 rung', () => {
    expect(resolveCandidates('claude-opus-5')[2]).toEqual({
      providerId: 'openai', transportProviderId: 'codex',
      model: 'gpt-6.1-sol', effort: 'high',
    });
    for (const [suffix, codexEffort] of [['high', 'xhigh'], ['xhigh', 'max']] as const) {
      const candidates = resolveCandidates(`claude-opus-5-${suffix}`);
      expect(candidates[2]).toEqual({
        providerId: 'openai', transportProviderId: 'codex',
        model: 'gpt-6.1-sol', effort: codexEffort,
      });
      expect(candidates[3]).toEqual({
        providerId: 'gemini', transportProviderId: 'cloud-code',
        model: 'gemini-3.8-flash', effort: 'high',
      });
    }
  });

  it('routes Opus max aliases through Sol 6.1 max with a muse max candidate', () => {
    for (const model of ['claude-opus-5', 'claude-opus-4-8']) {
      const candidates = resolveCandidates(`${model}-max`);
      expect(candidates).toEqual([
        {
          providerId: 'anthropic', transportProviderId: 'claude-code',
          model, effort: 'max',
        },
        {
          providerId: 'muse', transportProviderId: 'muse',
          model: 'muse-spark-1.3-contributor', effort: 'max',
        },
        {
          providerId: 'openai', transportProviderId: 'codex',
          model: 'gpt-6.1-sol', effort: 'max',
        },
        {
          providerId: 'gemini', transportProviderId: 'cloud-code',
          model: 'gemini-3.8-flash', effort: 'high',
        },
        {
          providerId: 'mistral', transportProviderId: 'mistral-vibe',
          model: 'zai-glm-5-3', effort: 'max',
        },
      ]);
    }
  });

  it('maps the GLM 5.3 supplemental fallback onto Opus, Claude 5.5 and Fable 5.2 families', () => {
    const glmEffort: Readonly<Record<string, string>> = {
      'claude-opus-5': 'max', 'claude-opus-5-high': 'max', 'claude-opus-5-xhigh': 'max', 'claude-opus-5-max': 'max',
      'claude-opus-4-8': 'max', 'claude-opus-4-8-xhigh': 'max', 'claude-opus-4-8-max': 'max',
      'claude-opus-5-5': 'high', 'claude-opus-5-5-low': 'high', 'claude-opus-5-5-medium': 'high',
      'claude-opus-5-5-high': 'max', 'claude-opus-5-5-xhigh': 'max', 'claude-opus-5-5-max': 'max',
      'claude-sonnet-5-5': 'high', 'claude-sonnet-5-5-low': 'high', 'claude-sonnet-5-5-medium': 'high',
      'claude-sonnet-5-5-high': 'max', 'claude-sonnet-5-5-xhigh': 'max', 'claude-sonnet-5-5-max': 'max',
      'claude-haiku-5-5': 'high', 'claude-haiku-5-5-low': 'high', 'claude-haiku-5-5-medium': 'high',
      'claude-haiku-5-5-high': 'max', 'claude-haiku-5-5-xhigh': 'max', 'claude-haiku-5-5-max': 'max',
      'claude-fable-5-2': 'high', 'claude-fable-5-2-low': 'high', 'claude-fable-5-2-medium': 'high',
      'claude-fable-5-2-high': 'max', 'claude-fable-5-2-xhigh': 'max', 'claude-fable-5-2-max': 'max',
    };
    for (const [alias, effort] of Object.entries(glmEffort)) {
      const glm = resolveCandidates(alias)
        .filter((target) => target.transportProviderId === 'mistral-vibe');
      expect(glm, alias).toEqual([{
        providerId: 'mistral', transportProviderId: 'mistral-vibe',
        model: 'zai-glm-5-3', effort,
      }]);
      // The GLM candidate is always the last fallback in the chain.
      expect(resolveCandidates(alias).at(-1)!.transportProviderId, alias)
        .toBe('mistral-vibe');
    }
    // Sonnet and Fable 5 aliases stay out of the GLM map (owner decision).
    for (const alias of ['claude-sonnet-5', 'claude-sonnet-5-xhigh', 'claude-fable-5']) {
      expect(
        resolveCandidates(alias).some((target) => target.transportProviderId === 'mistral-vibe'),
        alias,
      ).toBe(false);
    }
  });

  it('routes the Vibe CLI default alias mistral-medium-3.5 faithfully on mistral-vibe', () => {
    const target = {
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'mistral-medium-3.5',
    };
    expect(resolve('mistral-medium-3.5')).toEqual(target);
    expect(resolveCandidates('mistral-medium-3.5')).toEqual([target]);
  });

  it('routes the Vibe 2.26.1 wire API name mistral-vibe-cli-latest to the pinned Mistral target', () => {
    const target = {
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'mistral-medium-3.5',
    };
    expect(resolve('mistral-vibe-cli-latest')).toEqual(target);
    expect(resolveCandidates('mistral-vibe-cli-latest')).toEqual([target]);
  });

  it('keeps the Vibe wire alias eligible under every resolver and muse position', () => {
    const target = {
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'mistral-medium-3.5',
    };
    // Alias/canonical parity: the wire name serves the same target as the
    // canonical alias, dereferencing the same catalog profile (262144 ctx).
    expect(resolve('mistral-vibe-cli-latest')).toEqual(resolve('mistral-medium-3.5'));
    const profile = modelProfiles.find((candidate) =>
      candidate.providerId === 'mistral' && candidate.modelId === 'mistral-medium-3.5');
    expect(profile).toBeDefined();
    expect(profile?.capabilities.contextWindowTokens).toBe(262_144);
    for (const musePosition of ['off', 'after-claude', 'first', 'claude-last'] as const) {
      expect(createCanonicalTargetResolver({ allowEquivalentModels: true, musePosition })('mistral-vibe-cli-latest'))
        .toEqual(target);
      expect(createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true, musePosition })('mistral-vibe-cli-latest'))
        .toEqual([target]);
    }
    expect(describeCanonicalTargetRoutes().filter(({ requestedId }) =>
      requestedId === 'mistral-vibe-cli-latest')).toEqual([{
        requestedId: 'mistral-vibe-cli-latest',
        providerId: 'mistral', transportProviderId: 'mistral-vibe',
        model: 'mistral-medium-3.5', kind: 'alias',
      }]);
  });

  it('keeps every CLI default model on its own transport (muse, vibe, cloud-code)', () => {
    // Locks the no-repeat-request coverage: each CLI default alias resolves
    // faithfully without falling back to another provider.
    expect(resolve('muse-spark-1.3-contributor')).toEqual({
      providerId: 'muse', transportProviderId: 'muse',
      model: 'muse-spark-1.3-contributor',
    });
    expect(resolve('muse-wonder-1.0')).toEqual({
      providerId: 'muse', transportProviderId: 'muse',
      model: 'muse-wonder-1.0',
    });
    expect(resolve('muse-wonder-full-1.0')).toEqual({
      providerId: 'muse', transportProviderId: 'muse',
      model: 'muse-wonder-full-1.0',
    });
    expect(resolve('mistral-medium-3.5')).toMatchObject({ transportProviderId: 'mistral-vibe' });
    expect(resolve('gemini-3.8-flash')).toEqual({
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.8-flash',
    });
    expect(resolve('gemini-3.7-flash')).toEqual({
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.7-flash',
    });
  });

  it('routes every Claude tier to its mapped Cloud Code model', () => {
    // Owner mapping 2026-11-18: Opus 5.5 rows serve Gemini 4 Neon, Fable 5.2
    // rows serve Gemini 4 Carbon, Sonnet 5.5 and Haiku 5.5 rows serve Gemini 4
    // Hydrogen; every other row keeps 3.8 Flash at high effort.
    const neonEffort: Readonly<Record<string, string>> = {
      'claude-opus-5-5': 'medium', 'claude-opus-5-5-low': 'low',
      'claude-opus-5-5-medium': 'medium', 'claude-opus-5-5-high': 'high',
      'claude-opus-5-5-xhigh': 'xhigh', 'claude-opus-5-5-max': 'xhigh',
    };
    const carbonEffort: Readonly<Record<string, string>> = {
      'claude-fable-5-2': 'medium', 'claude-fable-5-2-low': 'low',
      'claude-fable-5-2-medium': 'medium', 'claude-fable-5-2-high': 'high',
      'claude-fable-5-2-xhigh': 'high', 'claude-fable-5-2-max': 'high',
    };
    const hydrogenEffort: Readonly<Record<string, string>> = {
      'claude-sonnet-5-5': 'medium', 'claude-sonnet-5-5-high': 'high',
      'claude-sonnet-5-5-xhigh': 'xhigh', 'claude-sonnet-5-5-max': 'xhigh',
      'claude-sonnet-5-5-medium': 'medium', 'claude-sonnet-5-5-low': 'low',
      'claude-haiku-5-5': 'medium', 'claude-haiku-5-5-high': 'high',
      'claude-haiku-5-5-xhigh': 'xhigh', 'claude-haiku-5-5-max': 'xhigh',
      'claude-haiku-5-5-medium': 'medium', 'claude-haiku-5-5-low': 'low',
    };
    const aliases = [
      'claude-opus-5', 'claude-opus-5-high', 'claude-opus-5-xhigh',
      'claude-opus-5-max', 'claude-opus-5-medium', 'claude-opus-5-low',
      'claude-opus-4-8', 'claude-opus-4-8-xhigh', 'claude-opus-4-8-max',
      'claude-opus-4-8-medium', 'claude-opus-4-8-low',
      'claude-sonnet-5', 'claude-sonnet-5-xhigh', 'claude-sonnet-5-medium',
      'claude-sonnet-5-low', 'claude-sonnet-4-6',
      'claude-fable-5', 'claude-fable-5-high', 'claude-fable-5-xhigh',
      'claude-fable-5-max', 'claude-fable-5-medium', 'claude-fable-5-low',
      ...Object.keys(neonEffort),
      ...Object.keys(carbonEffort),
      ...Object.keys(hydrogenEffort),
    ];

    for (const alias of aliases) {
      const expected = alias in neonEffort
        ? { model: 'gemini-4-neon', effort: neonEffort[alias]! }
        : alias in carbonEffort
          ? { model: 'gemini-4-carbon', effort: carbonEffort[alias]! }
          : alias in hydrogenEffort
            ? { model: 'gemini-4-hydrogen', effort: hydrogenEffort[alias]! }
            : { model: 'gemini-3.8-flash', effort: 'high' };
      const candidates = resolveCandidates(alias);
      const cloudCodeTargets = candidates.filter(
        ({ transportProviderId }) => transportProviderId === 'cloud-code',
      );
      expect(cloudCodeTargets).toHaveLength(1);
      expect(cloudCodeTargets[0]).toMatchObject({
        providerId: 'gemini',
        transportProviderId: 'cloud-code',
        ...expected,
      });
      expect(resolveTargetCapabilitySource(cloudCodeTargets[0]!)).toMatchObject({
        providerId: 'gemini',
        transportProviderId: 'cloud-code',
        ...expected,
      });
    }
  });

  it('keeps bare Muse ids provider-faithful', () => {
    expect(resolve('muse-spark-1.3')).toEqual({
      providerId: 'muse',
      transportProviderId: 'muse',
      model: 'muse-spark-1.3',
    });
    expect(resolve('muse-spark-1.3-contributor')).toEqual({
      providerId: 'muse',
      transportProviderId: 'muse',
      model: 'muse-spark-1.3-contributor',
    });
  });

  it('honors the musePosition integrator option (off | after-claude | first)', () => {
    const off = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true, musePosition: 'off' });
    expect(off('claude-opus-5-xhigh').map((target) => target.transportProviderId))
      .toEqual(['claude-code', 'codex', 'cloud-code', 'mistral-vibe']);

    const first = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true, musePosition: 'first' });
    expect(first('claude-opus-5-xhigh').map((target) => target.transportProviderId))
      .toEqual(['muse', 'claude-code', 'codex', 'cloud-code', 'mistral-vibe']);

    const afterClaude = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true, musePosition: 'after-claude' });
    expect(afterClaude('claude-opus-5-xhigh').map((target) => target.transportProviderId))
      .toEqual(['claude-code', 'muse', 'codex', 'cloud-code', 'mistral-vibe']);
  });

  it('supports the claude-last order (codex, muse, cloud, claude)', () => {
    const last = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true, musePosition: 'claude-last' });
    expect(last('claude-opus-5-xhigh').map((target) => target.transportProviderId))
      .toEqual(['codex', 'muse', 'cloud-code', 'claude-code', 'mistral-vibe']);
    // Every launch alias carries a muse candidate, so claude-last always
    // orders codex, muse, cloud, then faithful claude (mistral-vibe last).
    expect(last('claude-sonnet-5').map((target) => target.transportProviderId))
      .toEqual(['codex', 'muse', 'cloud-code', 'claude-code']);
  });

  it('keeps legacy Gemini capability aliases on 3.7 instead of 3.5', () => {
    for (const model of ['gemini-3.6-flash', 'gemini-3.1-pro']) {
      expect(resolveTargetCapabilitySource({
        providerId: 'gemini', transportProviderId: 'cloud-code', model,
      })).toEqual({
        providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.7-flash',
      });
    }
    expect(resolveCandidates('gemini-3.7-flash')).toEqual([{
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.7-flash',
    }]);
    expect(resolveCandidates('gemini-3.8-flash')).toEqual([{
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-3.8-flash',
    }]);
  });

  it('describes routes without account or credential fields', () => {
    expect(JSON.stringify(describeCanonicalTargetRoutes())).not.toMatch(
      /token|secret|accountId/i,
    );
  });

  it.each(['opus', 'sonnet'])('resolves Claude %s 5.6 aliases with the 5.5 routing policy', (family) => {
    for (const suffix of ['', '-low', '-medium', '-high', '-xhigh', '-max']) {
      const alias = `claude-${family}-5-6${suffix}`;
      const previous = `claude-${family}-5-5${suffix}`;
      expect(resolveCandidates(alias)).toHaveLength(4);
      expect(resolveCandidates(alias)).toEqual(resolveCandidates(previous));
      expect(createCanonicalTargetCandidatesResolver()(alias)).toEqual([]);
    }
  });

  it('routes claude-opus-5-5 through Wonder, Sol 6.2 and Neon without a faithful target', () => {
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] as const) {
      expect(modelProfiles.find((p) => p.providerId === 'anthropic' && p.modelId === id)).toBeDefined();
    }
    const muse = {
      providerId: 'muse', transportProviderId: 'muse',
      model: 'muse-wonder-1.0', effort: 'high',
    };
    const codex = {
      providerId: 'openai', transportProviderId: 'codex',
      model: 'gpt-6.2-sol', effort: 'high',
    };
    const cloud = {
      providerId: 'gemini', transportProviderId: 'cloud-code',
      model: 'gemini-4-neon', effort: 'medium',
    };
    const glm = {
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'zai-glm-5-3', effort: 'high',
    };
    expect(resolve('claude-opus-5-5')).toEqual(muse);
    expect(resolveCandidates('claude-opus-5-5')).toEqual([muse, codex, cloud, glm]);
    expect(describeCanonicalTargetRoutes().filter((route) => route.requestedId === 'claude-opus-5-5'))
      .toEqual([
        { requestedId: 'claude-opus-5-5', ...muse, kind: 'alias' },
        { requestedId: 'claude-opus-5-5', ...codex, kind: 'alias' },
        { requestedId: 'claude-opus-5-5', ...cloud, kind: 'alias' },
        { requestedId: 'claude-opus-5-5', ...glm, kind: 'alias' },
      ]);
  });

  it('routes claude-opus-5-5-max through Sol 6.2 max with a Wonder Full max candidate', () => {
    expect(resolveCandidates('claude-opus-5-5-max')).toEqual([
      {
        providerId: 'muse', transportProviderId: 'muse',
        model: 'muse-wonder-full-1.0', effort: 'max',
      },
      {
        providerId: 'openai', transportProviderId: 'codex',
        model: 'gpt-6.2-sol', effort: 'max',
      },
      {
        providerId: 'gemini', transportProviderId: 'cloud-code',
        model: 'gemini-4-neon', effort: 'xhigh',
      },
      {
        providerId: 'mistral', transportProviderId: 'mistral-vibe',
        model: 'zai-glm-5-3', effort: 'max',
      },
    ]);
  });

  it('routes the sonnet-5-5 family through Terra 6.1 at 1:1 effort without a faithful target', () => {
    // Owner mapping 2026-11-18: base rows use medium, then 1:1 up to the
    // model's top effort.
    const museEffort: Readonly<Record<string, string>> = {
      base: 'high', high: 'xhigh', xhigh: 'max', max: 'max', medium: 'high', low: 'medium',
    };
    const codexEffort: Readonly<Record<string, string>> = {
      base: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', medium: 'medium', low: 'low',
    };
    // Muse slot (owner request 2026-10-15): Wonder Full on max, Wonder on xhigh,
    // Spark kept on base/high/medium/low. Cloud slot (owner mapping
    // 2026-11-18): Hydrogen at the row effort (base/medium -> medium,
    // high -> high, xhigh/max -> xhigh, low -> low).
    const museModel: Readonly<Record<string, string>> = {
      base: 'muse-spark-1.3-contributor', high: 'muse-spark-1.3-contributor',
      xhigh: 'muse-wonder-1.0', max: 'muse-wonder-full-1.0',
      medium: 'muse-spark-1.3-contributor', low: 'muse-spark-1.3-contributor',
    };
    const cloud: Readonly<Record<string, { model: string; effort: string }>> = {
      base: { model: 'gemini-4-hydrogen', effort: 'medium' },
      high: { model: 'gemini-4-hydrogen', effort: 'high' },
      xhigh: { model: 'gemini-4-hydrogen', effort: 'xhigh' },
      max: { model: 'gemini-4-hydrogen', effort: 'xhigh' },
      medium: { model: 'gemini-4-hydrogen', effort: 'medium' },
      low: { model: 'gemini-4-hydrogen', effort: 'low' },
    };
    for (const [suffix, effort] of Object.entries(museEffort)) {
      const alias = suffix === 'base' ? 'claude-sonnet-5-5' : `claude-sonnet-5-5-${suffix}`;
      const glmEffort = suffix === 'high' || suffix === 'xhigh' || suffix === 'max' ? 'max' : 'high';
      expect(resolveCandidates(alias)).toEqual([
        {
          providerId: 'muse', transportProviderId: 'muse',
          model: museModel[suffix], effort,
        },
        {
          providerId: 'openai', transportProviderId: 'codex',
          model: 'gpt-6.1-terra', effort: codexEffort[suffix],
        },
        {
          providerId: 'gemini', transportProviderId: 'cloud-code',
          ...cloud[suffix],
        },
        {
          providerId: 'mistral', transportProviderId: 'mistral-vibe',
          model: 'zai-glm-5-3', effort: glmEffort,
        },
      ]);
    }
    expect(resolve('claude-sonnet-5-5-max')).toEqual({
      providerId: 'muse', transportProviderId: 'muse',
      model: 'muse-wonder-full-1.0', effort: 'max',
    });
  });

  it('routes the haiku-5-5 family through Luna 6 at 1:1 effort with Hydrogen on the cloud slot', () => {
    // Owner mapping 2026-11-18: base rows use medium, then 1:1 up to the
    // model's top effort (Wonder Full on max, Wonder on xhigh, Spark
    // elsewhere; Luna 6 on the codex slot; Hydrogen at the row effort on the
    // cloud slot) with no faithful Anthropic target.
    const museEffort: Readonly<Record<string, string>> = {
      base: 'high', high: 'xhigh', xhigh: 'max', max: 'max', medium: 'high', low: 'medium',
    };
    const codexEffort: Readonly<Record<string, string>> = {
      base: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', medium: 'medium', low: 'low',
    };
    const museModel: Readonly<Record<string, string>> = {
      base: 'muse-spark-1.3-contributor', high: 'muse-spark-1.3-contributor',
      xhigh: 'muse-wonder-1.0', max: 'muse-wonder-full-1.0',
      medium: 'muse-spark-1.3-contributor', low: 'muse-spark-1.3-contributor',
    };
    const cloud: Readonly<Record<string, { model: string; effort: string }>> = {
      base: { model: 'gemini-4-hydrogen', effort: 'medium' },
      high: { model: 'gemini-4-hydrogen', effort: 'high' },
      xhigh: { model: 'gemini-4-hydrogen', effort: 'xhigh' },
      max: { model: 'gemini-4-hydrogen', effort: 'xhigh' },
      medium: { model: 'gemini-4-hydrogen', effort: 'medium' },
      low: { model: 'gemini-4-hydrogen', effort: 'low' },
    };
    for (const [suffix, effort] of Object.entries(museEffort)) {
      const alias = suffix === 'base' ? 'claude-haiku-5-5' : `claude-haiku-5-5-${suffix}`;
      const glmEffort = suffix === 'high' || suffix === 'xhigh' || suffix === 'max' ? 'max' : 'high';
      expect(resolveCandidates(alias)).toEqual([
        {
          providerId: 'muse', transportProviderId: 'muse',
          model: museModel[suffix], effort,
        },
        {
          providerId: 'openai', transportProviderId: 'codex',
          model: 'gpt-6-luna', effort: codexEffort[suffix],
        },
        {
          providerId: 'gemini', transportProviderId: 'cloud-code',
          ...cloud[suffix],
        },
        {
          providerId: 'mistral', transportProviderId: 'mistral-vibe',
          model: 'zai-glm-5-3', effort: glmEffort,
        },
      ]);
    }
    expect(resolve('claude-haiku-5-5')).toEqual({
      providerId: 'muse', transportProviderId: 'muse',
      model: 'muse-spark-1.3-contributor', effort: 'high',
    });
  });

  it('maps the Neon/Hydrogen table on the muse and cloud slots (owner mapping 2026-11-18)', () => {
    const spark = 'muse-spark-1.3-contributor';
    const wonder = 'muse-wonder-1.0';
    const wonderFull = 'muse-wonder-full-1.0';
    // [alias, muse model, muse effort, cloud model, cloud effort]
    const rows: ReadonlyArray<readonly [string, string, string, string, string]> = [
      ['claude-opus-5-5', wonder, 'high', 'gemini-4-neon', 'medium'],
      ['claude-opus-5-5-high', wonder, 'xhigh', 'gemini-4-neon', 'high'],
      ['claude-opus-5-5-xhigh', wonderFull, 'max', 'gemini-4-neon', 'xhigh'],
      ['claude-opus-5-5-max', wonderFull, 'max', 'gemini-4-neon', 'xhigh'],
      ['claude-opus-5-5-medium', wonder, 'high', 'gemini-4-neon', 'medium'],
      ['claude-opus-5-5-low', spark, 'medium', 'gemini-4-neon', 'low'],
      ['claude-sonnet-5-5', spark, 'high', 'gemini-4-hydrogen', 'medium'],
      ['claude-sonnet-5-5-high', spark, 'xhigh', 'gemini-4-hydrogen', 'high'],
      ['claude-sonnet-5-5-xhigh', wonder, 'max', 'gemini-4-hydrogen', 'xhigh'],
      ['claude-sonnet-5-5-max', wonderFull, 'max', 'gemini-4-hydrogen', 'xhigh'],
      ['claude-sonnet-5-5-medium', spark, 'high', 'gemini-4-hydrogen', 'medium'],
      ['claude-sonnet-5-5-low', spark, 'medium', 'gemini-4-hydrogen', 'low'],
      ['claude-haiku-5-5', spark, 'high', 'gemini-4-hydrogen', 'medium'],
      ['claude-haiku-5-5-high', spark, 'xhigh', 'gemini-4-hydrogen', 'high'],
      ['claude-haiku-5-5-xhigh', wonder, 'max', 'gemini-4-hydrogen', 'xhigh'],
      ['claude-haiku-5-5-max', wonderFull, 'max', 'gemini-4-hydrogen', 'xhigh'],
      ['claude-haiku-5-5-medium', spark, 'high', 'gemini-4-hydrogen', 'medium'],
      ['claude-haiku-5-5-low', spark, 'medium', 'gemini-4-hydrogen', 'low'],
    ];
    for (const [alias, museModel, museEffort, cloudModel, cloudEffort] of rows) {
      const byTransport = new Map(
        resolveCandidates(alias).map((target) => [target.transportProviderId, target]),
      );
      expect(byTransport.get('muse'), `${alias} muse`).toEqual({
        providerId: 'muse', transportProviderId: 'muse',
        model: museModel, effort: museEffort,
      });
      expect(byTransport.get('cloud-code'), `${alias} cloud`).toEqual({
        providerId: 'gemini', transportProviderId: 'cloud-code',
        model: cloudModel, effort: cloudEffort,
      });
    }
  });

  it('keeps all four fallback transports for the 5.5 families on every muse position', () => {
    for (const musePosition of ['off', 'after-claude', 'first', 'claude-last'] as const) {
      const resolveAt = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true, musePosition });
      for (const alias of ['claude-opus-5-5', 'claude-sonnet-5-5-max']) {
        const transports = resolveAt(alias).map((candidate) => candidate.transportProviderId);
        if (musePosition === 'off') {
          expect(transports).toEqual(['codex', 'cloud-code', 'mistral-vibe']);
        } else {
          expect(transports).toContain('muse');
          expect(transports).toContain('codex');
          expect(transports).toContain('cloud-code');
          expect(transports).toContain('mistral-vibe');
        }
      }
    }
  });

  it('keeps CANONICAL_TARGET_MAPPINGS aligned with the selection-first target for each model', () => {
    for (const [requestedId, canonicalTarget] of Object.entries(CANONICAL_TARGET_MAPPINGS)) {
      expect(canonicalTarget).toEqual(expectedSelectionFirstTarget(requestedId));
    }
  });

  it('keeps launch alias single-target mappings aligned with the first route target', () => {
    for (const [requestedId, targets] of Object.entries(LAUNCH_ALIAS_ROUTE_MAPPINGS)) {
      if (targets.length > 0) {
        const expectedPrimary = expectedSelectionFirstTarget(requestedId);
        expect(
          expectedPrimary.providerId === targets[0]!.providerId
          && expectedPrimary.model === targets[0]!.model
        ).toBe(true);
      }
    }
  });
});

describe('Mistral-hosted flash models (GLM 5.3 Flash, DeepSeek 4.1 Flash)', () => {
  const resolve = createCanonicalTargetResolver({ allowEquivalentModels: true });
  const strictResolve = createCanonicalTargetResolver();
  const strictCandidates = createCanonicalTargetCandidatesResolver();

  it('declares both flash catalog profiles on the Mistral provider with unverified specifics', () => {
    for (const modelId of ['zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017']) {
      const profile = modelProfiles.find((candidate) => candidate.modelId === modelId);
      expect(profile, modelId).toMatchObject({
        providerId: 'mistral',
        modelId,
        reasoningTier: 'advanced',
      });
      expect(profile?.capabilities.contextWindowTokens, modelId).toBeUndefined();
      expect(profile?.capabilities.maxOutputTokens, modelId).toBeUndefined();
      expect(profile?.capabilities.reasoning.supportedEfforts, modelId)
        .toEqual(modelId === 'zai-glm-5-3-flash' ? ['low', 'high', 'max'] : undefined);
    }
  });

  it('routes both upstream wire ids faithfully on the mistral-vibe transport', () => {
    for (const modelId of ['zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017']) {
      const target = {
        providerId: 'mistral', transportProviderId: 'mistral-vibe', model: modelId,
      };
      expect(resolve(modelId), modelId).toEqual(target);
      expect(strictResolve(modelId), modelId).toEqual(target);
      expect(strictCandidates(modelId), modelId).toEqual([target]);
    }
  });

  it('resolves the stable aliases to the upstream wire ids under the strict resolver', () => {
    const cases = [
      ['glm-5.3-flash', 'zai-glm-5-3-flash'],
      ['deepseek-4.1-flash', 'deepseek-v4-1-flash-1017'],
    ] as const;
    for (const [alias, model] of cases) {
      const target = {
        providerId: 'mistral', transportProviderId: 'mistral-vibe', model,
      };
      expect(strictResolve(alias), alias).toEqual(target);
      expect(strictCandidates(alias), alias).toEqual([target]);
      expect(resolve(alias), alias).toEqual(target);
    }
  });

  it('accepts effort suffixes on the glm flash alias exactly like the wire id', () => {
    const target = { providerId: 'mistral', model: 'zai-glm-5-3-flash' };
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(normalizeExactModelId(`glm-5.3-flash-${effort}`), effort).toBe('zai-glm-5-3-flash');
      expect(normalizeExactModelId(`zai-glm-5-3-flash-${effort}`), effort).toBe('zai-glm-5-3-flash');
      expect(isExactModelTarget(`glm-5.3-flash-${effort}`, target), effort).toBe(true);
    }
  });

  it('accepts effort suffixes on the deepseek flash alias exactly like the wire id', () => {
    const target = { providerId: 'mistral', model: 'deepseek-v4-1-flash-1017' };
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(normalizeExactModelId(`deepseek-4.1-flash-${effort}`), effort).toBe('deepseek-v4-1-flash-1017');
      expect(normalizeExactModelId(`deepseek-v4-1-flash-1017-${effort}`), effort).toBe('deepseek-v4-1-flash-1017');
      expect(isExactModelTarget(`deepseek-4.1-flash-${effort}`, target), effort).toBe(true);
    }
  });

  it('describes the alias rows as kind=alias and the wire ids as kind=faithful', () => {
    const routes = describeCanonicalTargetRoutes();
    expect(routes.filter((route) => route.requestedId === 'glm-5.3-flash')).toEqual([{
      requestedId: 'glm-5.3-flash',
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'zai-glm-5-3-flash', kind: 'alias',
    }]);
    expect(routes.filter((route) => route.requestedId === 'deepseek-4.1-flash')).toEqual([{
      requestedId: 'deepseek-4.1-flash',
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'deepseek-v4-1-flash-1017', kind: 'alias',
    }]);
    expect(routes.filter((route) => route.requestedId === 'zai-glm-5-3-flash')).toEqual([{
      requestedId: 'zai-glm-5-3-flash',
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'zai-glm-5-3-flash', kind: 'faithful',
    }]);
    expect(routes.filter((route) => route.requestedId === 'deepseek-v4-1-flash-1017')).toEqual([{
      requestedId: 'deepseek-v4-1-flash-1017',
      providerId: 'mistral', transportProviderId: 'mistral-vibe',
      model: 'deepseek-v4-1-flash-1017', kind: 'faithful',
    }]);
  });
});

describe('Native Mistral 5 fast tiers (Mistral 5 Flash, Mistral 5 Nano)', () => {
  const resolve = createCanonicalTargetResolver({ allowEquivalentModels: true });
  const strictResolve = createCanonicalTargetResolver();
  const strictCandidates = createCanonicalTargetCandidatesResolver();
  const cases = [
    ['mistral-5-flash', 'mistral-5-0-flash', 'Mistral 5 Flash'],
    ['mistral-5-nano', 'mistral-5-0-nano', 'Mistral 5 Nano'],
  ] as const;

  it('declares both catalog profiles on the Mistral provider with unverified specifics', () => {
    for (const [modelId, , label] of cases) {
      const profile = modelProfiles.find((candidate) => candidate.modelId === modelId);
      expect(profile, modelId).toMatchObject({
        providerId: 'mistral',
        modelId,
        label,
        reasoningTier: 'standard',
        defaultTaskHints: ['chat'],
      });
      // No documented model card: vision, context window, max output and the
      // effort ladder stay unknown (omitted), never guessed.
      expect(profile?.capabilities.modalities.input, modelId).not.toContain('image');
      expect(profile?.capabilities.contextWindowTokens, modelId).toBeUndefined();
      expect(profile?.capabilities.maxOutputTokens, modelId).toBeUndefined();
      expect(profile?.capabilities.reasoning.supportedEfforts, modelId).toBeUndefined();
    }
  });

  it('routes both wire ids faithfully on the mistral-vibe transport', () => {
    for (const [modelId] of cases) {
      const target = {
        providerId: 'mistral', transportProviderId: 'mistral-vibe', model: modelId,
      };
      expect(resolve(modelId), modelId).toEqual(target);
      expect(strictResolve(modelId), modelId).toEqual(target);
      expect(strictCandidates(modelId), modelId).toEqual([target]);
    }
  });

  it('resolves the dated aliases to the wire ids under the strict resolver', () => {
    for (const [model, alias] of cases) {
      const target = {
        providerId: 'mistral', transportProviderId: 'mistral-vibe', model,
      };
      expect(strictResolve(alias), alias).toEqual(target);
      expect(strictCandidates(alias), alias).toEqual([target]);
      expect(resolve(alias), alias).toEqual(target);
      expect(normalizeExactModelId(alias), alias).toBe(model);
      expect(normalizeExactModelId(`${alias}-high`), alias).toBe(model);
    }
  });

  it('accepts effort suffixes on the dated aliases exactly like the wire ids', () => {
    for (const [model, alias] of cases) {
      const target = { providerId: 'mistral', model };
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
        expect(normalizeExactModelId(`${alias}-${effort}`), `${alias}-${effort}`).toBe(model);
        expect(normalizeExactModelId(`${model}-${effort}`), `${model}-${effort}`).toBe(model);
        expect(isExactModelTarget(`${alias}-${effort}`, target), `${alias}-${effort}`).toBe(true);
        expect(isExactModelTarget(`${model}-${effort}`, target), `${model}-${effort}`).toBe(true);
      }
    }
  });

  it('describes the dated alias rows as kind=alias and the wire ids as kind=faithful', () => {
    const routes = describeCanonicalTargetRoutes();
    for (const [model, alias] of cases) {
      expect(routes.filter((route) => route.requestedId === alias)).toEqual([{
        requestedId: alias,
        providerId: 'mistral', transportProviderId: 'mistral-vibe',
        model, kind: 'alias',
      }]);
      expect(routes.filter((route) => route.requestedId === model)).toEqual([{
        requestedId: model,
        providerId: 'mistral', transportProviderId: 'mistral-vibe',
        model, kind: 'faithful',
      }]);
    }
  });
});

it('defaults to exact identity without enabling the cross-model table', () => {
  const resolve = createCanonicalTargetCandidatesResolver();
  expect(resolve('claude-opus-5-5')).toEqual([]);
  expect(resolve('gpt-6.1-sol')).toEqual([{ providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.1-sol' }]);
  expect(resolve('gpt-6.2-sol')).toEqual([{ providerId: 'openai', transportProviderId: 'codex', model: 'gpt-6.2-sol' }]);
});

describe('Gemini 4 Helium (gemini-4-helium / alias gemini-helium)', () => {
  const target = { providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-helium' };

  it('declares the canonical catalog profile from the Cloud Code catalogue evidence', () => {
    const profile = modelProfiles.find((candidate) => candidate.modelId === 'gemini-4-helium');
    expect(profile).toMatchObject({
      providerId: 'gemini',
      modelId: 'gemini-4-helium',
      label: 'Gemini 4 Helium',
      reasoningTier: 'advanced',
    });
    expect(profile?.capabilities.contextWindowTokens).toBe(1_048_576);
    expect(profile?.capabilities.maxOutputTokens).toBe(262_144);
    expect(profile?.capabilities.reasoning.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('serves gemini:gemini-4-helium through createLlmMesh and GeminiAdapter on a direct API key', async () => {
    const generate = vi.fn(async (request: { providerId?: string; modelId?: string }) => ({
      id: 'resp_direct_helium',
      providerId: 'gemini' as const,
      modelId: request.modelId ?? 'gemini-4-helium',
      message: { role: 'assistant' as const, content: 'ok' },
      text: 'ok',
      toolCalls: [],
      finishReason: 'stop' as const,
    }));
    const client = {
      generate,
      stream: vi.fn(),
    };
    const mesh = createLlmMesh({
      registry: createProviderRegistry([new GeminiAdapter({ client })]),
      authResolver: async () => ({
        material: { type: 'direct-token', token: 'test-gemini-api-key', label: 'Gemini direct' },
        descriptor: { sourceType: 'direct-token', label: 'Gemini direct' },
      }),
    });

    await mesh.generate({ model: 'gemini:gemini-4-helium', messages: [{ role: 'user', content: 'hello' }] });
    await mesh.generate({ model: 'gemini:gemini-4-hydrogen', messages: [{ role: 'user', content: 'hello' }] });

    expect(generate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ providerId: 'gemini', modelId: 'gemini-4-helium' }),
      expect.objectContaining({ auth: expect.objectContaining({ descriptor: { sourceType: 'direct-token', label: 'Gemini direct' } }) }),
    );
    expect(generate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ providerId: 'gemini', modelId: 'gemini-4-hydrogen' }),
      expect.objectContaining({ auth: expect.objectContaining({ descriptor: { sourceType: 'direct-token', label: 'Gemini direct' } }) }),
    );
  });

  it('routes gemini-4-helium faithfully, keeps gemini-helium as a routing alias, and keeps Hydrogen', () => {
    expect(createCanonicalTargetResolver()('gemini-4-helium')).toEqual(target);
    expect(createCanonicalTargetCandidatesResolver()('gemini-4-helium')).toEqual([target]);
    expect(createCanonicalTargetResolver()('gemini-helium')).toEqual(target);
    expect(createCanonicalTargetCandidatesResolver()('gemini-helium')).toEqual([target]);
    expect(createCanonicalTargetResolver()('gemini-4-hydrogen')).toEqual({
      providerId: 'gemini', transportProviderId: 'cloud-code', model: 'gemini-4-hydrogen',
    });
    expect(describeCanonicalTargetRoutes().filter((route) => route.requestedId === 'gemini-4-helium'))
      .toEqual([{ requestedId: 'gemini-4-helium', ...target, kind: 'faithful' }]);
    expect(describeCanonicalTargetRoutes().filter((route) => route.requestedId === 'gemini-helium'))
      .toEqual([{ requestedId: 'gemini-helium', ...target, kind: 'alias' }]);
  });

  it('accepts effort suffixes as routing controls on both gemini-4-helium and gemini-helium', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(normalizeExactModelId(`gemini-4-helium-${effort}`)).toBe('gemini-4-helium');
      expect(isExactModelTarget(`gemini-4-helium-${effort}`, { providerId: 'gemini', model: 'gemini-4-helium' })).toBe(true);
      expect(normalizeExactModelId(`gemini-helium-${effort}`)).toBe('gemini-4-helium');
      expect(isExactModelTarget(`gemini-helium-${effort}`, { providerId: 'gemini', model: 'gemini-4-helium' })).toBe(true);
    }
  });
});
