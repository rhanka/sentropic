import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../src/app';
import {
  authenticatedRequest,
  cleanupAuthData,
  createAuthenticatedUser,
} from '../utils/auth-helper';

describe('llm-mesh model projections', () => {
  let user: Awaited<ReturnType<typeof createAuthenticatedUser>>;

  beforeEach(async () => {
    user = await createAuthenticatedUser('editor');
  });

  afterEach(async () => {
    await cleanupAuthData();
  });

  it('returns provider catalog with provider/model pairs', async () => {
    const response = await authenticatedRequest(
      app,
      'GET',
      '/api/v1/models/catalog',
      user.sessionToken!
    );

    expect(response.status).toBe(200);
    const data = await response.json();

    expect(Array.isArray(data.providers)).toBe(true);
    expect(Array.isArray(data.models)).toBe(true);
    expect(JSON.stringify(data)).not.toMatch(/accessToken|refreshToken|keyring/);

    const providerIds = data.providers.map((provider: { provider_id: string }) => provider.provider_id);
    expect(providerIds).toContain('openai');
    expect(providerIds).toContain('gemini');
    expect(providerIds).toContain('anthropic');
    expect(providerIds).toContain('mistral');
    expect(providerIds).toContain('cohere');
    expect(providerIds).toContain('gcp');
    expect(providerIds).toContain('muse');

    const modelsByProvider = (pid: string) =>
      data.models
        .filter((m: { provider_id: string }) => m.provider_id === pid)
        .map((m: { model_id: string }) => m.model_id)
        .sort();

    expect(modelsByProvider('openai')).toEqual([
      'gpt-4.1-nano',
      'gpt-5.4-nano',
      'gpt-5.5',
      'gpt-5.6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-6-astra',
      'gpt-6-luna',
      'gpt-6-sol',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6.3-astra',
    ]);
    expect(modelsByProvider('gemini')).toEqual([
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash',
      'gemini-3.7-flash',
      'gemini-3.8-flash',
      'gemini-4-argon',
      'gemini-4-carbon',
      'gemini-4-helium',
      'gemini-4-hydrogen',
      'gemini-4-neon',
    ]);
    // Owner rule: the bare Claude 5.5 ids are gateway aliases, never product
    // catalog models; the real models stay seat-only and unlisted here.
    expect(modelsByProvider('anthropic')).toEqual([
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-fable-5-2',
      'claude-opus-4-8',
      'claude-opus-5',
      'claude-opus-5-6',
      'claude-sonnet-5',
      'claude-sonnet-5-6',
    ]);
    expect(modelsByProvider('mistral')).toEqual([
      'deepseek-v4-1-flash-1017',
      'magistral-medium-2509',
      'mistral-5-flash',
      'mistral-5-nano',
      'mistral-large-4',
      'mistral-medium-3.5',
      'mistral-small-2603',
      'zai-glm-5-3',
      'zai-glm-5-3-flash',
    ]);
    expect(modelsByProvider('cohere')).toEqual(['command-a-03-2025', 'command-a-reasoning-08-2025']);
    expect(modelsByProvider('gcp')).toEqual([
      'anthropic/claude-opus-4-6@gcp',
      'anthropic/claude-sonnet-4-6@gcp',
      'google/gemini-3.1-flash-lite@gcp',
      'google/gemini-3.5-flash@gcp',
    ]);
    expect(modelsByProvider('muse')).toEqual([
      'muse-ember-1.0',
      'muse-ember-1.1',
      'muse-spark-1.3',
      'muse-spark-1.3-contributor',
      'muse-wonder-1.0',
      'muse-wonder-full-1.0',
    ]);
    expect(data.models).toHaveLength(52);

    expect(data.defaults).toBeDefined();
    expect(typeof data.defaults.provider_id).toBe('string');
    expect(typeof data.defaults.model_id).toBe('string');

    const hasDefaultPair = data.models.some(
      (model: { provider_id: string; model_id: string }) =>
        model.provider_id === data.defaults.provider_id &&
        model.model_id === data.defaults.model_id
    );

    expect(hasDefaultPair).toBe(true);
  });

  it('migrates legacy Gemini defaults when user overrides with the old light model id', async () => {
    const updateResponse = await authenticatedRequest(
      app,
      'PUT',
      '/api/v1/me/ai-settings',
      user.sessionToken!,
      { defaultModel: 'gemini-2.5-flash-lite' }
    );
    expect(updateResponse.status).toBe(200);

    const response = await authenticatedRequest(
      app,
      'GET',
      '/api/v1/models/catalog',
      user.sessionToken!
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.defaults.provider_id).toBe('gemini');
    expect(data.defaults.model_id).toBe('gemini-3.1-flash-lite');
  });

  it('migrates the retired OpenAI nano default to its registered successor', async () => {
    const updateResponse = await authenticatedRequest(
      app,
      'PUT',
      '/api/v1/me/ai-settings',
      user.sessionToken!,
      { defaultModel: 'gpt-4.1-nano' }
    );
    expect(updateResponse.status).toBe(200);

    const response = await authenticatedRequest(
      app,
      'GET',
      '/api/v1/models/catalog',
      user.sessionToken!
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.defaults.provider_id).toBe('openai');
    expect(data.defaults.model_id).toBe('gpt-5.4-nano');
  });

  it('migrates legacy Gemini Pro defaults to Gemini 3.5 Flash', async () => {
    const updateResponse = await authenticatedRequest(
      app,
      'PUT',
      '/api/v1/me/ai-settings',
      user.sessionToken!,
      { defaultModel: 'gemini-3.1-pro-preview-customtools' }
    );
    expect(updateResponse.status).toBe(200);

    const response = await authenticatedRequest(
      app,
      'GET',
      '/api/v1/models/catalog',
      user.sessionToken!
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.defaults.provider_id).toBe('gemini');
    expect(data.defaults.model_id).toBe('gemini-3.5-flash');
  });

  it('migrates legacy OpenAI defaults when user overrides with gpt-5.2', async () => {
    const updateResponse = await authenticatedRequest(
      app,
      'PUT',
      '/api/v1/me/ai-settings',
      user.sessionToken!,
      { defaultModel: 'gpt-5.2' }
    );
    expect(updateResponse.status).toBe(200);

    const response = await authenticatedRequest(
      app,
      'GET',
      '/api/v1/models/catalog',
      user.sessionToken!
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.defaults.provider_id).toBe('openai');
    expect(data.defaults.model_id).toBe('gpt-5.6-luna');
  });
});
