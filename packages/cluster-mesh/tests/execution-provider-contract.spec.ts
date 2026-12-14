import { describe, expect, it } from 'vitest';
import {
  EXECUTION_PROVIDER_IDS,
  EXECUTION_PROVIDER_OPERATIONS,
  EXECUTION_PROVIDER_REFUSAL_CODES,
  validateExecutionProviderRequest,
  type ExecutionProviderAdapterV1,
  type ExecutionProviderMeteringRecordV1,
  type ExecutionProviderRequestV1,
} from '../src/execution/providers/contract.js';

const validRequest: ExecutionProviderRequestV1 = {
  provider: 'codex',
  model: 'gpt-5-codex',
  credentialHandle: 'cred-handle:codex:acct-1',
  operation: 'launch',
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
};

describe('execution provider contract (E10r)', () => {
  it('exposes closed provider, operation, and refusal sets', () => {
    expect(EXECUTION_PROVIDER_IDS).toEqual([
      'codex', 'claude', 'gemini-api', 'vertex', 'agy', 'deepseek', 'muse-ember', 'hydrogen', 'own-runtime',
    ]);
    expect(EXECUTION_PROVIDER_OPERATIONS).toEqual(['launch', 'status', 'cancel']);
    expect(EXECUTION_PROVIDER_REFUSAL_CODES).toEqual([
      'invalid_request', 'unknown_provider', 'missing_model', 'unsupported_model', 'missing_credential_handle',
      'credential_value_forbidden', 'unsupported_operation', 'fallback_forbidden', 'reauth_required',
      'unsupported_identity', 'budget_exhausted', 'provider_unavailable',
    ]);
  });

  it('accepts a valid provider request with session or workspace ref and metering type', () => {
    expect(validateExecutionProviderRequest(validRequest)).toEqual({ ok: true, value: validRequest });
    const sessionOnly = {
      provider: 'agy', model: 'gemini-4-neon', credentialHandle: 'vault://tenant/agy/seat-1',
      operation: 'status', sessionId: 'session-2',
    } as const;
    expect(validateExecutionProviderRequest(sessionOnly)).toEqual({ ok: true, value: sessionOnly });
    const workspaceOnly = {
      provider: 'vertex', model: 'gemini-2.5-pro', credentialHandle: 'vault://tenant/vertex/sa-1',
      operation: 'cancel', workspaceId: 'workspace-2',
    } as const;
    expect(validateExecutionProviderRequest(workspaceOnly)).toEqual({ ok: true, value: workspaceOnly });

    const metering: ExecutionProviderMeteringRecordV1 = {
      provider: 'codex', model: 'gpt-5-codex', operation: 'launch',
      inputTokens: 120, outputTokens: 45, costUsd: 0.01, durationMs: 850, recordedAt: '2026-12-14T00:00:00Z',
    };
    const adapter: ExecutionProviderAdapterV1 = {
      provider: 'codex',
      supportedOperations: ['launch', 'status', 'cancel'],
      launch: async () => ({ ok: true, value: { provider: 'codex', runId: 'run-1', state: 'running', metering } }),
      status: async () => ({ ok: true, value: { provider: 'codex', runId: 'run-1', state: 'completed', metering } }),
      cancel: async () => ({ ok: true, value: { provider: 'codex', runId: 'run-1', state: 'cancelled' } }),
    };
    expect(adapter.supportedOperations).toEqual(['launch', 'status', 'cancel']);
  });

  it.each([
    ['non-object request', null, 'invalid_request'],
    ['array request', [], 'invalid_request'],
    ['missing session and workspace ref', { ...validRequest, sessionId: undefined, workspaceId: undefined }, 'invalid_request'],
    ['partial invalid workspace ref', { ...validRequest, sessionId: 'session-1', workspaceId: '' }, 'invalid_request'],
    ['unknown provider', { ...validRequest, provider: 'unknown-cli' }, 'unknown_provider'],
    ['missing model', { ...validRequest, model: '   ' }, 'missing_model'],
    ['missing credential handle', { ...validRequest, credentialHandle: '' }, 'missing_credential_handle'],
    ['unsupported operation', { ...validRequest, operation: 'resume' }, 'unsupported_operation'],
  ])('refuses %s with typed refusal %s', (_label, input, code) => {
    const result = validateExecutionProviderRequest(input);
    expect(result).toMatchObject({ ok: false, error: { code } });
  });

  it('refuses credential values passed instead of an opaque handle', () => {
    for (const bad of [
      { ...validRequest, credentialHandle: 'sk-proj-secret123' },
      { ...validRequest, credentialHandle: 'AIzaSyFakeKey12345' },
      { ...validRequest, credentialHandle: 'Bearer tok-abc' },
      { ...validRequest, credentialHandle: 'bearer tok-lower' },
      { ...validRequest, credentialHandle: 'basic dXNlcjpwYXNz' },
      { ...validRequest, extra: 'bearer tok-lower' },
      { ...validRequest, extra: 'basic dXNlcjpwYXNz' },
      { ...validRequest, credentialHandle: 'ya29.a0FakeGoogleOAuthToken' },
      { ...validRequest, credentialHandle: 'ASIA1234567890EXAMPLE' },
      { ...validRequest, credentialHandle: 'ghu_userToken123' },
      { ...validRequest, credentialHandle: 'ghr_refreshToken123' },
      { ...validRequest, credentialHandle: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' },
      { ...validRequest, credentialHandle: { secret: 'raw' } },
      { ...validRequest, apiKey: 'sk-12345' },
      { ...validRequest, credential: 'raw-secret' },
      { ...validRequest, api_key: 'sk-12345' },
      { ...validRequest, API_KEY: 'sk-12345' },
      { ...validRequest, secret: 'raw-secret' },
      { ...validRequest, token: 'tok-secret' },
      { ...validRequest, password: 'pw-secret' },
      { ...validRequest, headers: { Authorization: 'Bearer tok-abc' } },
      { ...validRequest, env: { OPENAI_API_KEY: 'sk-proj-abc' } },
      { ...validRequest, extra: { nested: { private_key: 'pem-data' } } },
    ]) {
      expect(validateExecutionProviderRequest(bad)).toMatchObject({
        ok: false,
        error: { code: 'credential_value_forbidden' },
      });
    }
  });

  it('refuses unknown keys at every level without silent stripping', () => {
    expect(validateExecutionProviderRequest({ ...validRequest, extraField: 'unexpected' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(validateExecutionProviderRequest({ ...validRequest, nested: { foo: 'bar' } })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('refuses invalid or non-coercible operations without throwing or echoing untrusted input', () => {
    for (const op of [Object.create(null), Symbol('launch'), 42, { toString: () => { throw new Error('boom'); } }]) {
      const res = validateExecutionProviderRequest({ ...validRequest, operation: op });
      expect(res).toMatchObject({ ok: false, error: { code: 'unsupported_operation' } });
    }
    const leaked = validateExecutionProviderRequest({ ...validRequest, operation: 'untrusted-op-secret-payload' });
    expect(leaked.ok).toBe(false);
    if (!leaked.ok) {
      expect(leaked.error.code).toBe('unsupported_operation');
      expect(leaked.error.message).not.toContain('untrusted-op-secret-payload');
    }
  });

  it('never falls back implicitly to another provider and enforces adapter capabilities', () => {
    const mismatch = validateExecutionProviderRequest(
      { ...validRequest, provider: 'claude' },
      { provider: 'codex' },
    );
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'unknown_provider', provider: 'claude' } });

    const unsupportedOp = validateExecutionProviderRequest(
      { ...validRequest, operation: 'cancel' },
      { provider: 'codex', supportedOperations: ['launch', 'status'] },
    );
    expect(unsupportedOp).toMatchObject({ ok: false, error: { code: 'unsupported_operation' } });

    for (const bad of [
      { ...validRequest, fallbackProvider: 'claude' },
      { ...validRequest, fallback_provider: 'claude' },
      { ...validRequest, FALLBACK_PROVIDERS: ['claude'] },
      { ...validRequest, meta: { fallback_provider: 'claude' } },
    ]) {
      expect(validateExecutionProviderRequest(bad)).toMatchObject({
        ok: false,
        error: { code: 'fallback_forbidden' },
      });
    }
  });
});
