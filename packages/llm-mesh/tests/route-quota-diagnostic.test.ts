import { describe, expect, it, vi } from 'vitest';
import type { AccountTransportAcquisition } from '../src/account-transports.js';
import { InMemoryKeyring } from '../src/node/keyring/in-memory-keyring.js';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import type { ProviderRequest } from '../src/service/facade.js';
import { LocalAccountTransportService } from '../src/service/local-account-transport-service.js';
import { CloudCodeProviderAdapter } from '../src/transport/cloud-code-transport.js';

const SUBJECT = { principalRef: 'session-a', ownerScopeRef: 'owner-a' };

const noopRuntime = () => ({
  async generate() { throw new Error('unused'); },
  async stream() { return { async *[Symbol.asyncIterator]() {} }; },
});

const registerActiveCloudCodeAccount = (service: LocalAccountTransportService, accountId = 'cc-quota') => {
  service.registerAccount({
    accountId,
    targetProviderId: 'gemini',
    transportProviderId: 'cloud-code',
    accessToken: 'secret-access-token',
    status: 'active',
    modelIds: ['gemini-4-hydrogen'],
    expiresAt: '2099-01-01T00:00:00.000Z',
    enrollmentCompletedAt: '2026-08-01T00:00:00Z',
    ownerScopeRef: 'owner-a',
  });
};

const newService = () => new LocalAccountTransportService(
  new InMemoryKeyring(),
  new Map(),
  { async resolveConfig() { return {}; } },
);

describe('route diagnostic for a provider quota refusal', () => {
  it('reports the rate-limit code with retryAfter when every candidate fails with quota and a retry-after', async () => {
    const service = newService();
    registerActiveCloudCodeAccount(service);
    const directory = service.createRouteDirectory(noopRuntime());
    const planner = new InMemoryRoutePlanner({ directory });

    const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
    const attempt = await planner.prepareAttempt(
      SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-1', 0,
    );
    await attempt.recordOutcome({
      reason: 'rate-limited', retryable: true, retryAfterMs: 30_000, healthScope: 'provider-model',
    });

    // The account never flips to reauth: a quota refusal is not a credential failure.
    const eligible = await directory.listEligible(SUBJECT);
    expect(eligible[0]?.readiness).not.toBe('reauth-required');
    expect((await service.listAccounts('owner-a'))[0]?.status).not.toBe('reauth_required');

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual({
      code: 'rate-limited',
      transportProviderId: 'cloud-code',
      message: expect.any(String),
      retryAfterMs: 30_000,
      retryAfter: 30,
    });
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);

    // The planner's no-route diagnostic carries the quota code, not reauth-required.
    await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
      code: 'no-route',
      diagnostic: { code: 'rate-limited', transportProviderId: 'cloud-code', retryAfterMs: 30_000 },
    });
  });

  it('reports the rate-limit code without retryAfter when the quota refusal carries none', async () => {
    const service = newService();
    registerActiveCloudCodeAccount(service);
    const directory = service.createRouteDirectory(noopRuntime());
    const planner = new InMemoryRoutePlanner({ directory });

    const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
    const attempt = await planner.prepareAttempt(
      SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-2', 0,
    );
    await attempt.recordOutcome({
      reason: 'rate-limited', retryable: true, healthScope: 'provider-model',
    });

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe('rate-limited');
    expect(diagnostics[0]?.transportProviderId).toBe('cloud-code');
    expect(diagnostics[0]?.retryAfterMs).toBeUndefined();
    expect(diagnostics[0]?.retryAfter).toBeUndefined();
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);

    await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
      code: 'no-route',
      diagnostic: { code: 'rate-limited', transportProviderId: 'cloud-code' },
    });
  });

  it('still reports reauth-required for a genuinely invalid credential (401 auth failure)', async () => {
    const service = newService();
    registerActiveCloudCodeAccount(service);
    const directory = service.createRouteDirectory(noopRuntime());
    const planner = new InMemoryRoutePlanner({ directory });

    const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
    const attempt = await planner.prepareAttempt(
      SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-3', 0,
    );
    await attempt.recordOutcome({ reason: 'auth-failed', retryable: false, healthScope: 'account' });

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe('reauth-required');
    expect(diagnostics[0]?.transportProviderId).toBe('cloud-code');
  });
});

const createMockAcquisition = (): {
  acquisition: AccountTransportAcquisition;
  outcomes: unknown[];
} => {
  const outcomes: unknown[] = [];
  const acquisition: AccountTransportAcquisition = {
    material: {
      type: 'account-transport',
      provider: 'cloud-code',
      accessToken: 'token-abc-123',
      accountId: 'acct_cc_999',
      metadata: { cloudaicompanionProject: 'test-cloud-code-proj' },
    },
    descriptor: {
      sourceType: 'account-transport',
      accountProviderId: 'cloud-code',
      accountId: 'acct_cc_999',
    },
    lease: {
      leaseId: 'lease_1', accountId: 'acct_cc_999',
      stableSessionId: 'session_1', createdAt: new Date().toISOString(),
    },
    reservation: {
      reservationId: 'reservation_foo-bar', accountId: 'acct_cc_999',
      leaseId: 'lease_1', expiresAt: new Date().toISOString(),
    },
    runtime: {
      stableSessionId: 'session_1',
      metadata: { cloudaicompanionProject: 'test-cloud-code-proj' },
    },
    async recordOutcome(outcome) { outcomes.push(outcome); },
  };
  return { acquisition, outcomes };
};

const runAdapter = async (
  fetchFn: typeof fetch,
  acquisition: AccountTransportAcquisition,
) => {
  const adapter = new CloudCodeProviderAdapter(fetchFn);
  const events: unknown[] = [];
  for await (const event of adapter.execute(
    acquisition,
    { modelId: 'gemini-4-hydrogen', contents: [] } as ProviderRequest,
    new AbortController().signal,
  )) {
    events.push(event);
  }
  return events;
};

describe('cloud-code transport quota classification', () => {
  it('classifies a 403 RESOURCE_EXHAUSTED refusal as rate_limited with Retry-After, never auth_failed', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded for quota metric "GenerateRequests"',
      },
    }), { status: 403, headers: { 'Retry-After': '12' } }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 403,
      retryAfterMs: 12_000,
    }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: expect.stringContaining('rate limit'),
      statusCode: 403,
      retryAfterMs: 12_000,
    }]);
  });

  it('classifies a 429 refusal as rate_limited with retryAfterMs', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response('rate limited', {
      status: 429,
      headers: { 'Retry-After': '5' },
    }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 429, retryAfterMs: 5_000,
    }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: 'Cloud Code rate limit exceeded (429)',
      statusCode: 429,
      retryAfterMs: 5_000,
    }]);
  });

  it('keeps a 401 as auth_failed (real credential failure)', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response('Unauthorized', { status: 401 }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 401 }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'auth_failed',
      message: 'Cloud Code authentication failed (401)',
      statusCode: 401,
    }]);
  });

  it('keeps a non-quota 403 as auth_failed', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' },
    }), { status: 403 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
  });

  it('keeps a 403 PERMISSION_DENIED whose message mentions "quota project" as auth_failed, never rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'The caller does not have permission: the API requires a quota project '
          + '(x-goog-user-project / quota project) to be set for this request',
      },
    }), { status: 403 }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'auth_failed',
      message: 'Cloud Code authentication failed (403)',
      statusCode: 403,
    }]);
  });

  it('keeps a 403 with a non-JSON body containing "quota" as auth_failed, never rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(
      'quota exceeded for this project (plain text body)',
      { status: 403 },
    ));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'auth_failed',
      message: 'Cloud Code authentication failed (403)',
      statusCode: 403,
    }]);
  });

  it('classifies a 403 carrying an ErrorInfo RATE_LIMIT_EXCEEDED reason as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        message: 'The request is being throttled',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'RATE_LIMIT_EXCEEDED',
          domain: 'cloudcode-pa.googleapis.com',
        }],
      },
    }), { status: 403, headers: { 'Retry-After': '7' } }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 403,
      retryAfterMs: 7_000,
    }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: 'Cloud Code rate limit exceeded (403)',
      statusCode: 403,
      retryAfterMs: 7_000,
    }]);
  });

  it('classifies an in-stream SSE 429 RESOURCE_EXHAUSTED error as rate_limited with its RetryInfo delay', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED",'
          + '"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"30s"}]}}\n\n',
        ));
        controller.close();
      },
    });
    const mockFetch = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: 'Quota exceeded',
      statusCode: 429,
      retryAfterMs: 30_000,
    }]);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 429, retryAfterMs: 30_000,
    }]);
  });

  it('classifies an in-stream SSE RESOURCE_EXHAUSTED error without code 429 as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for this account"}}\n\n',
        ));
        controller.close();
      },
    });
    const mockFetch = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: 'Quota exceeded for this account',
      statusCode: 429,
    }]);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 429 }]);
  });

  it('never classifies an in-stream SSE error from message prose: PERMISSION_DENIED mentioning quota stays a plain error', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":403,"status":"PERMISSION_DENIED","message":"quota project required for this caller"}}\n\n',
        ));
        controller.close();
      },
    });
    const mockFetch = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(events).toEqual([{
      kind: 'error',
      code: '403',
      message: 'quota project required for this caller',
    }]);
    expect(outcomes).toEqual([{ status: 'failed' }]);
  });
});
