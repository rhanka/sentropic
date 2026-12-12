import { describe, expect, it, vi } from 'vitest';
import { GeminiAdapter } from '../src/adapters.js';
import { createLlmMesh } from '../src/mesh.js';
import { InMemoryKeyring } from '../src/node/keyring/in-memory-keyring.js';
import { createProviderRegistry } from '../src/registry.js';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import type { PreparedRouteAttempt } from '../src/routing-contracts.js';
import { LocalAccountTransportService } from '../src/service/local-account-transport-service.js';
import { CloudCodeRuntimeClient } from '../src/transport/cloud-code-runtime-client.js';

// Integration seam for the quota diagnostic (review PR #1171 pass B): a real
// 403 quota refusal travels the production path — persisted keyring account
// -> restorePersistedAccounts registration -> LocalAccountTransportService
// acquire -> route attempt injection -> LlmMesh runtime -> GeminiAdapter ->
// CloudCodeRuntimeClient -> CloudCodeProviderAdapter -> mocked fetch. The
// classification the llm-gateway derives from the thrown error
// (classifyRouteError in route-flow-core.ts: code "rate_limited" maps to
// reason "rate-limited" with retryAfterMs) is then recorded through the REAL
// prepared-attempt outcome path, so the coordinator cooldown, the persisted
// keyring status, and the route diagnostics are all exercised — none of the
// assertions is vacuous (the account exists only as a keyring record before
// the first plan, exactly like a restarted process).
const OWNER = 'owner-a';
const ACCOUNT_ID = 'cc-quota-seam';
const SUBJECT = { principalRef: 'session-a', ownerScopeRef: OWNER };
const CATALOGUE = JSON.stringify({ models: { 'gemini-4-hydrogen': {} } });

// The account index key is a private static on the service; the literal is
// the persisted contract (see restorePersistedAccounts).
const ACCOUNT_INDEX_KEY = 'sentropic-llm-mesh:accounts:index';

const sseDone = () => new Response(
  'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"usageMetadata":{}}]}\n\n',
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

type GenerationResponder = () => Response;

const cloudCodeFetch = (respond: GenerationResponder) =>
  vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(':fetchAvailableModels')) {
      return new Response(CATALOGUE, { status: 200 });
    }
    return respond();
  });

const seedPersistedAccount = async (keyring: InMemoryKeyring): Promise<void> => {
  await keyring.setSecret(`sentropic-llm-mesh:${ACCOUNT_ID}:public`, JSON.stringify({
    accountId: ACCOUNT_ID,
    accountLabel: 'quota seam',
    providerId: 'cloud-code',
    status: 'active',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    account: {
      accountId: ACCOUNT_ID,
      ownerScopeRef: OWNER,
      accountLabel: 'quota seam',
      targetProviderId: 'gemini',
      transportProviderId: 'cloud-code',
      status: 'active',
      modelIds: ['gemini-4-hydrogen'],
      enrollmentCompletedAt: '2026-08-01T00:00:00.000Z',
      metadata: { cloudaicompanionProject: 'test-cloud-code-proj' },
    },
  }));
  await keyring.setSecret(`sentropic-llm-mesh:${ACCOUNT_ID}:envelope`, JSON.stringify({
    accountId: ACCOUNT_ID,
    accessToken: 'secret-access-token',
    expiresAt: '2099-01-01T00:00:00.000Z',
    authClientConfigVersion: 'v1.0.0',
  }));
  await keyring.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify([ACCOUNT_ID]));
};

const setup = (fetchFn: typeof fetch) => {
  const keyring = new InMemoryKeyring();
  const service = new LocalAccountTransportService(
    keyring, new Map(), { async resolveConfig() { return {}; } },
  );
  const mesh = createLlmMesh({
    registry: createProviderRegistry([
      new GeminiAdapter({ client: new CloudCodeRuntimeClient(fetchFn) }),
    ]),
  });
  const directory = service.createRouteDirectory(mesh);
  const planner = new InMemoryRoutePlanner({ directory });
  return { keyring, service, directory, planner };
};

const prepareQuotaAttempt = async (
  planner: InMemoryRoutePlanner,
  requestId: string,
): Promise<PreparedRouteAttempt> => {
  const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
  const attempt = await planner.prepareAttempt(
    SUBJECT, plan.planRef, plan.candidateRefs[0]!, requestId, 0,
  );
  return attempt;
};

type QuotaRefusalError = Error & {
  code?: unknown; statusCode?: unknown; retryAfterMs?: unknown; retryable?: unknown;
};

const generateOnAttempt = async (
  attempt: PreparedRouteAttempt,
): Promise<QuotaRefusalError> => {
  const error = await attempt.generate({
    messages: [{ role: 'user', content: 'hello' }],
  }).then(
    () => new Error('expected a refusal') as QuotaRefusalError,
    (err: QuotaRefusalError) => err,
  );
  return error;
};

describe('cloud-code quota refusal end-to-end through the real runtime seam', () => {
  it('cools the account down (never reauth) and reports the rate-limited diagnostic with the retry delay', async () => {
    const respond = () => new Response(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded for quota metric "GenerateRequests"',
      },
    }), { status: 403, headers: { 'Retry-After': '12' } });
    const fetchFn = cloudCodeFetch(respond);
    const { keyring, service, directory, planner } = setup(fetchFn as unknown as typeof fetch);
    await seedPersistedAccount(keyring);

    const attempt = await prepareQuotaAttempt(planner, 'req-e2e-1');
    const error = await generateOnAttempt(attempt);

    // The runtime bridge must surface the typed refusal the gateway
    // classifier turns into a rate-limited classification.
    expect(error).toMatchObject({
      code: 'rate_limited',
      statusCode: 403,
      retryAfterMs: 12_000,
      retryable: true,
    });

    await attempt.recordOutcome({
      reason: 'rate-limited',
      retryable: error.retryable === true,
      healthScope: 'provider-model',
      ...(typeof error.retryAfterMs === 'number' ? { retryAfterMs: error.retryAfterMs } : {}),
    });

    // The account cools down (never flips to reauth_required), and the
    // persisted status says so — read back through the keyring, not the
    // in-memory map.
    const accounts = await service.listAccounts(OWNER);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.status).toBe('cooldown');
    expect(accounts[0]?.status).not.toBe('reauth_required');
    const persistedPublic = await keyring.getSecret(`sentropic-llm-mesh:${ACCOUNT_ID}:public`);
    expect(persistedPublic).toContain('"status":"cooldown"');
    expect(persistedPublic).toContain('"lastRateLimitRetryAfterMs":12000');
    expect(persistedPublic).not.toContain('"status":"reauth_required"');

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe('rate-limited');
    expect(diagnostics[0]?.transportProviderId).toBe('cloud-code');
    expect(diagnostics[0]?.retryAfterMs).toBeLessThanOrEqual(12_000);
    expect(diagnostics[0]?.retryAfterMs).toBeGreaterThan(0);
    expect(diagnostics[0]?.retryAfter).toBe(12);
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);

    await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
      code: 'no-route',
      diagnostic: { code: 'rate-limited', transportProviderId: 'cloud-code' },
    });
  });

  it('transitions the same stack to reauth_required on a 401 credential failure (non-vacuous pairing)', async () => {
    const respond = () => new Response('Unauthorized', { status: 401 });
    const fetchFn = cloudCodeFetch(respond);
    const { keyring, service, directory, planner } = setup(fetchFn as unknown as typeof fetch);
    await seedPersistedAccount(keyring);

    const attempt = await prepareQuotaAttempt(planner, 'req-e2e-2');
    const error = await generateOnAttempt(attempt);

    expect(error).toMatchObject({ code: 'auth_failed', statusCode: 401 });

    await attempt.recordOutcome({
      reason: 'auth-failed',
      retryable: false,
      healthScope: 'account',
    });

    const accounts = await service.listAccounts(OWNER);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.status).toBe('reauth_required');
    const persistedPublic = await keyring.getSecret(`sentropic-llm-mesh:${ACCOUNT_ID}:public`);
    expect(persistedPublic).toContain('"status":"reauth_required"');
    expect(persistedPublic).not.toContain('rate-limited');
    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe('reauth-required');
    expect(diagnostics[0]?.transportProviderId).toBe('cloud-code');
    await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
      code: 'no-route',
      diagnostic: { code: 'reauth-required', transportProviderId: 'cloud-code' },
    });
  });

  it('recovers after the retry-after window and a success clears the rate-limited diagnostic', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      let quotaRefused = false;
      const respond = () => {
        if (!quotaRefused) {
          quotaRefused = true;
          return new Response(JSON.stringify({
            error: { code: 403, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
          }), { status: 403, headers: { 'Retry-After': '12' } });
        }
        return sseDone();
      };
      const fetchFn = cloudCodeFetch(respond);
      const { keyring, service, directory, planner } = setup(fetchFn as unknown as typeof fetch);
      await seedPersistedAccount(keyring);

      const attempt = await prepareQuotaAttempt(planner, 'req-e2e-3');
      const error = await generateOnAttempt(attempt);
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, healthScope: 'provider-model',
        ...(typeof error.retryAfterMs === 'number' ? { retryAfterMs: error.retryAfterMs } : {}),
      });
      await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
        code: 'no-route',
      });

      // Past the 12s Retry-After the account is eligible again with no
      // lease/reservation leak: a fresh acquire + successful generation
      // completes, and the success clears the stale rate-limited note.
      vi.setSystemTime(new Date('2026-12-08T12:00:13.000Z'));
      const retryAttempt = await prepareQuotaAttempt(planner, 'req-e2e-4');
      const response = await retryAttempt.generate({
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(response.text).toBe('ok');
      await retryAttempt.complete();

      const accounts = await service.listAccounts(OWNER);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.status).toBe('active');
      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the stale retry note from the persisted record once the cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const respond = () => new Response(JSON.stringify({
        error: { code: 403, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
      }), { status: 403, headers: { 'Retry-After': '12' } });
      const fetchFn = cloudCodeFetch(respond);
      const { keyring, planner } = setup(fetchFn as unknown as typeof fetch);
      await seedPersistedAccount(keyring);

      const attempt = await prepareQuotaAttempt(planner, 'req-e2e-5');
      const error = await generateOnAttempt(attempt);
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, healthScope: 'provider-model',
        ...(typeof error.retryAfterMs === 'number' ? { retryAfterMs: error.retryAfterMs } : {}),
      });
      const persistedDuringCooldown = await keyring.getSecret(`sentropic-llm-mesh:${ACCOUNT_ID}:public`);
      expect(persistedDuringCooldown).toContain('"lastRateLimitRetryAfterMs":12000');

      // Natural expiry with no outcome in between: the lifecycle sweep
      // returns the seat to active and persists it — a stale provider delay
      // must not survive into the recovered record (a restart would restore
      // it and could misreport a later cooldown as rate-limited).
      vi.setSystemTime(new Date('2026-12-08T12:00:13.000Z'));
      const recovered = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      expect(recovered.candidateRefs.length).toBeGreaterThan(0);
      const persistedAfterRecovery = await keyring.getSecret(`sentropic-llm-mesh:${ACCOUNT_ID}:public`);
      expect(persistedAfterRecovery).toContain('"status":"active"');
      expect(persistedAfterRecovery).not.toContain('lastRateLimitRetryAfterMs');
      expect(persistedAfterRecovery).not.toContain('rateLimitUntil');
      expect(persistedAfterRecovery).not.toContain('explicitRetryUntil');
    } finally {
      vi.useRealTimers();
    }
  });
});
