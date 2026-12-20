import { describe, expect, it } from 'vitest';
import { modelProfiles } from '../src/catalog.js';
import {
  DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
  EquivalenceCouncilError,
  validateEquivalenceCouncil,
} from '../src/equivalence-council.js';

describe('model equivalence council', () => {
  const now = new Date('2026-08-08T12:00:00Z');

  it('classifies every catalog model exactly once', () => {
    expect(() => validateEquivalenceCouncil(
      DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      modelProfiles,
      now,
    )).not.toThrow();
  });

  it('derives the 5.5 aliases to their first standard target while classifying real 5.5 catalog profiles', () => {
    for (const [alias, effort, modelId, hasProfile] of [
      ['claude-opus-5-5', 'high', 'muse-wonder-1.0', true],
      ['claude-opus-5-5-max', 'max', 'muse-wonder-full-1.0', false],
      ['claude-sonnet-5-5', 'high', 'muse-spark-1.3-contributor', true],
      ['claude-haiku-5-5', 'high', 'muse-spark-1.3-contributor', true],
    ] as const) {
      expect(DEFAULT_MODEL_EQUIVALENCE_COUNCIL.aliases.find(
        (entry) => entry.alias === alias,
      )).toEqual({
        alias, providerId: 'muse', modelId,
        transportProviderId: 'muse', effort,
      });
      expect(modelProfiles.some((profile) => profile.modelId === alias)).toBe(hasProfile);
      if (hasProfile) {
        expect(DEFAULT_MODEL_EQUIVALENCE_COUNCIL.exclusions.map((entry) => `${entry.providerId}:${entry.modelId}`))
          .toContain(`anthropic:${alias}`);
      } else {
        expect(DEFAULT_MODEL_EQUIVALENCE_COUNCIL.exclusions.map((entry) => entry.modelId))
          .not.toContain(alias);
      }
    }
    expect(() => validateEquivalenceCouncil(
      DEFAULT_MODEL_EQUIVALENCE_COUNCIL, modelProfiles, now,
    )).not.toThrow();
  });

  it('classifies Gemini 3.8 Flash, Fable 5.1, and GPT-6 Astra explicitly', () => {
    const excluded = DEFAULT_MODEL_EQUIVALENCE_COUNCIL.exclusions.map(
      ({ providerId, modelId }) => `${providerId}:${modelId}`,
    );

    expect(excluded).toContain('anthropic:claude-fable-5-1');
    expect(excluded).toContain('anthropic:claude-fable-5-2');
    expect(excluded).toContain('gemini:gemini-3.8-flash');
    expect(excluded).toContain('gemini:gemini-4-argon');
    expect(excluded).toContain('gemini:gemini-4-carbon');
    expect(excluded).toContain('gemini:gemini-4-hydrogen');
    expect(excluded).toContain('gemini:gemini-4-helium');
    expect(excluded).toContain('gemini:gemini-4-neon');
    expect(excluded).toContain('openai:gpt-6-astra');
    expect(excluded).toContain('openai:gpt-6.3-astra');
    expect(excluded).toContain('mistral:mistral-5-flash');
    expect(excluded).toContain('mistral:mistral-5-nano');
    expect(excluded).toContain('openai:gpt-6.2-sol');
  });

  it('fails when a newly added catalog model is not reviewed', () => {
    const profiles = [...modelProfiles, {
      ...modelProfiles[0],
      modelId: 'unreviewed-model' as never,
    }];

    expect(() => validateEquivalenceCouncil(
      DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      profiles,
      now,
    )).toThrow(/model must be classified exactly once: openai:unreviewed-model/);
  });

  it('fails closed when an exclusion expires', () => {
    const council = {
      ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      exclusions: DEFAULT_MODEL_EQUIVALENCE_COUNCIL.exclusions.map((entry, index) =>
        index === 0 ? { ...entry, expiresAt: '2026-08-01T00:00:00Z' } : entry),
    };

    expect(() => validateEquivalenceCouncil(council, modelProfiles, now))
      .toThrow(EquivalenceCouncilError);
  });

  it('fails closed when the council publication itself expires', () => {
    expect(() => validateEquivalenceCouncil({
      ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      expiresAt: '2026-08-01T00:00:00Z',
    }, modelProfiles, now)).toThrow(/expired council/);
  });

  it('rejects member capabilities explicitly marked unsupported', () => {
    const council = {
      ...DEFAULT_MODEL_EQUIVALENCE_COUNCIL,
      exclusions: DEFAULT_MODEL_EQUIVALENCE_COUNCIL.exclusions.filter(
        (entry) => entry.modelId !== 'gpt-4.1-nano',
      ),
      groups: [{
        id: 'reasoning-fixture', intent: 'reasoning' as const,
        expiresAt: '2027-01-01T00:00:00Z',
        evidence: [{
          suite: 'fixture', artifact: 'fixture.json', measuredAt: '2026-08-01T00:00:00Z',
          dimensions: { quality: 'equivalent' },
        }],
        members: [{
          providerId: 'openai', modelId: 'gpt-4.1-nano', rank: 1,
          requiredCapabilities: ['reasoning' as const],
        }],
      }],
    };

    expect(() => validateEquivalenceCouncil(council, modelProfiles, now))
      .toThrow(/missing capability reasoning: openai:gpt-4.1-nano/);
  });
});
