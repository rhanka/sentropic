import { describe, expect, it } from 'vitest';

import { providerIds, knownModelIdsByProvider } from '../src/providers.js';
import {
  MuseAdapter,
  createDefaultProviderAdapters,
  type ProviderAdapter,
} from '../src/adapters.js';
import { createProviderRegistry } from '../src/registry.js';
import { getProviderProfile, getModelProfile } from '../src/catalog.js';

const MUSE_CATALOG_KEYS = [
  'muse-spark-1.3',
  'muse-spark-1.3-contributor',
  'muse-wonder-1.0',
  'muse-ember-1.0',
  'muse-ember-1.1',
  'muse-wonder-full-1.0',
] as const;

describe('muse provider package surface', () => {
  it('keeps muse in the ordered provider catalog including the decision-only provider', () => {
    expect(providerIds).toContain('muse');
    expect(providerIds).toHaveLength(9);
    expect([...providerIds]).toEqual([
      'openai',
      'gemini',
      'anthropic',
      'mistral',
      'cohere',
      'gcp',
      'local',
      'muse',
      'typesafe',
    ]);
  });

  it('lists the Muse model ids (Spark base + contributor, Wonder + Wonder Full) for muse', () => {
    expect(knownModelIdsByProvider.muse).toEqual(MUSE_CATALOG_KEYS);
  });

  it('registers a MuseAdapter via createDefaultProviderAdapters', () => {
    const adapters = createDefaultProviderAdapters();
    const muse = adapters.find(
      (adapter: ProviderAdapter) => adapter.provider.providerId === 'muse',
    );

    expect(muse).toBeInstanceOf(MuseAdapter);
    expect(adapters).toHaveLength(8);
  });

  it('exposes the Muse models through the registry built from default adapters', () => {
    const registry = createProviderRegistry(createDefaultProviderAdapters());
    const muse = registry.requireProvider('muse');

    expect(muse.listModels().map((model) => model.modelId)).toEqual(MUSE_CATALOG_KEYS);
  });

  it('declares the Meta provider family with advanced reasoning capabilities', () => {
    const profile = getProviderProfile('muse');

    expect(profile.family).toBe('meta');
    expect(profile.capabilities.reasoning.support).not.toBe('unsupported');
  });

  it('profiles both tiers with the contributor variant as the discounted option', () => {
    const base = getModelProfile('muse', 'muse-spark-1.3');
    const contributor = getModelProfile('muse', 'muse-spark-1.3-contributor');

    expect(base?.modelId).toBe('muse-spark-1.3');
    expect(base?.reasoningTier).toBe('advanced');
    expect(contributor?.modelId).toBe('muse-spark-1.3-contributor');
    expect(contributor?.reasoningTier).toBe('advanced');
  });

  it('profiles Muse Wonder and Muse Wonder Full as advanced Meta models', () => {
    const wonder = getModelProfile('muse', 'muse-wonder-1.0');
    const full = getModelProfile('muse', 'muse-wonder-full-1.0');

    expect(wonder?.label).toBe('Muse Wonder');
    expect(wonder?.reasoningTier).toBe('advanced');
    expect(wonder?.capabilities.reasoning.supportedEfforts).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max',
    ]);
    expect(full?.label).toBe('Muse Wonder Full');
    expect(full?.reasoningTier).toBe('advanced');
  });

  it('should expose Ember as one vision model supporting low to max', () => {
    const ember = getModelProfile('muse', 'muse-ember-1.0');
    expect(ember?.label).toBe('Muse Ember');
    expect(ember?.capabilities.contextWindowTokens).toBe(1_000_000);
    expect(ember?.capabilities.modalities.input).toContain('image');
    expect(ember?.capabilities.reasoning.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('should expose Ember 1.1 as a vision model supporting low to max next to Ember 1.0', () => {
    const ember = getModelProfile('muse', 'muse-ember-1.1');
    expect(ember?.label).toBe('Muse Ember 1.1');
    expect(ember?.reasoningTier).toBe('advanced');
    expect(ember?.capabilities.contextWindowTokens).toBe(1_000_000);
    expect(ember?.capabilities.modalities.input).toContain('image');
    expect(ember?.capabilities.reasoning.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(getModelProfile('muse', 'muse-ember-1.0')?.modelId).toBe('muse-ember-1.0');
  });

  it('declares one effort list per Muse model in the catalog (contributor capped at xhigh)', () => {
    // Official Meta docs: max "isn't available with muse-spark-1.3-contributor".
    const expected: Record<string, readonly string[]> = {
      'muse-spark-1.3': ['low', 'medium', 'high', 'xhigh', 'max'],
      'muse-spark-1.3-contributor': ['low', 'medium', 'high', 'xhigh'],
      'muse-wonder-1.0': ['low', 'medium', 'high', 'xhigh', 'max'],
      'muse-ember-1.0': ['low', 'medium', 'high', 'xhigh', 'max'],
      'muse-ember-1.1': ['low', 'medium', 'high', 'xhigh', 'max'],
      'muse-wonder-full-1.0': ['low', 'medium', 'high', 'xhigh', 'max'],
    };
    for (const [modelId, efforts] of Object.entries(expected)) {
      expect(getModelProfile('muse', modelId as never)?.capabilities.reasoning.supportedEfforts).toEqual(efforts);
    }
  });
});
