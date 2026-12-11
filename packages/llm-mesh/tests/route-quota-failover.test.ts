import { describe, expect, it, vi } from 'vitest';
import { GeminiAdapter } from '../src/adapters.js';
import { createLlmMesh } from '../src/mesh.js';
import { InMemoryKeyring } from '../src/node/keyring/in-memory-keyring.js';
import { createProviderRegistry } from '../src/registry.js';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import { DEFAULT_ROUTE_POLICY } from '../src/routing-policy.js';
import { LocalAccountTransportService } from '../src/service/local-account-transport-service.js';
import { CloudCodeRuntimeClient } from '../src/transport/cloud-code-runtime-client.js';

// End-to-end seam for PR #1171 x 0.38.16 multi-account failover: a real
// cloud-code quota refusal (HTTP 403 carrying RESOURCE_EXHAUSTED) on the
// priority account must classify as quota exhaustion, so the priority
// executor rotates to the next account in the same request. It must never
// classify as an auth failure: that would trigger same-account recovery
// and flip the account to reauth_required, blocking failover for a second
// Gemini account on the same transport. The whole production path is real
// (LocalAccountTransportService directory + InMemoryRoutePlanner +
// executePriorityAccountPlan + mesh runtime + CloudCodeRuntimeClient +
// mocked fetch); the only fake is the wire.
const OWNER = 'owner-a';
const SUBJECT = { principalRef: 'session-a', ownerScopeRef: OWNER };
const CATALOGUE = JSON.stringify({ models: { 'gemini-4-hydrogen': {} } });

const priorityPolicyOverride = {
  ...DEFAULT_ROUTE_POLICY,
  accountFailover: 'priority' as const,
  rotateEquivalentAccounts: true,
  stickyAccount: false,
  maxAttempts: 2,
};

// Seeded keyring records (the production restart shape), so the persisted
// :public status is the observable outcome, exactly as in
// route-quota-integration.test.ts.
const ACCOUNT_INDEX_KEY = 'sentropic-llm-mesh:accounts:index';

const seedPersistedAccount = async (
  keyring: InMemoryKeyring,
  accountId: string,
  priority: number,
): Promise<void> => {
  await keyring.setSecret(`sentropic-llm-mesh:${accountId}:public`, JSON.stringify({
    accountId,
    accountLabel: accountId,
    providerId: 'cloud-code',
    status: 'active',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    account: {
      accountId,
      ownerScopeRef: OWNER,
      accountLabel: accountId,
      targetProviderId: 'gemini',
      transportProviderId: 'cloud-code',
      status: 'active',
      modelIds: ['gemini-4-hydrogen'],
      enrollmentCompletedAt: '2026-08-01T00:00:00.000Z',
      priority,
      metadata: { cloudaicompanionProject: 'test-cloud-code-proj' },
    },
  }));
  await keyring.setSecret(`sentropic-llm-mesh:${accountId}:envelope`, JSON.stringify({
    accountId,
    accessToken: `token-${accountId}`,
    expiresAt: '2099-01-01T00:00:00.000Z',
    authClientConfigVersion: 'v1.0.0',
  }));
};

// Two wirings carry the same quota evidence: a 403 body on the HTTP
// response, and the HTTP 200 SSE frame Gemini sends when the quota is hit
// while the stream is already open. The second one is the case under test:
// the refusal is the stream's first event, not an HTTP status.
type QuotaWire = 'http-403' | 'sse-200';

const quotaRefusal = () => new Response(JSON.stringify({
  error: {
    code: 403,
    status: 'RESOURCE_EXHAUSTED',
    message: 'Quota exceeded for quota metric "GenerateRequests"',
  },
}), { status: 403, headers: { 'Retry-After': '12' } });

const sseQuotaRefusal = () => new Response(
  `data: ${JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for quota metric "GenerateRequests"',
      details: [{
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: '7s',
      }],
    },
  })}\n\n`,
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

const sseDone = () => new Response(
  'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"usageMetadata":{}}]}\n\n',
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

// quotaFor: account ids whose generation call answers the quota refusal;
// every other generation call succeeds. quotaWire selects how the refusal
// reaches the client: an HTTP 403, or an HTTP 200 stream whose first event
// is the quota error.
const cloudCodeFetch = (quotaFor: ReadonlySet<string>, quotaWire: QuotaWire = 'http-403') =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes(':fetchAvailableModels')) {
      return new Response(CATALOGUE, { status: 200 });
    }
    const authorization = new Headers(init?.headers as HeadersInit | undefined)
      .get('authorization') ?? '';
    const accountId = [...quotaFor].find((id) => authorization.includes(id));
    if (!accountId) return sseDone();
    return quotaWire === 'sse-200' ? sseQuotaRefusal() : quotaRefusal();
  });

const setup = async (quotaFor: ReadonlySet<string>, quotaWire: QuotaWire = 'http-403') => {
  const keyring = new InMemoryKeyring();
  await seedPersistedAccount(keyring, 'cc_primary', 100);
  await seedPersistedAccount(keyring, 'cc_secondary', 50);
  await keyring.setSecret(ACCOUNT_INDEX_KEY, JSON.stringify(['cc_primary', 'cc_secondary']));
  const service = new LocalAccountTransportService(
    keyring, new Map(), { async resolveConfig() { return {}; } },
  );
  const mesh = createLlmMesh({
    registry: createProviderRegistry([
      new GeminiAdapter({
        client: new CloudCodeRuntimeClient(cloudCodeFetch(quotaFor, quotaWire) as unknown as typeof fetch),
      }),
    ]),
  });
  const directory = service.createRouteDirectory(mesh);
  const planner = new InMemoryRoutePlanner({ directory });
  return { keyring, service, directory, planner };
};

const executePriority = async (
  planner: InMemoryRoutePlanner,
  requestId: string,
  onAccountServed?: (event: { type: 'account-served'; accountId: string }) => void,
) => {
  const plan = await planner.plan(SUBJECT, {
    requestedModel: 'gemini-4-hydrogen',
    policyOverride: priorityPolicyOverride,
  });
  return planner.executePriorityAccountPlan!(SUBJECT, plan.planRef, requestId, {
    dispatch: (attempt) => attempt.generate({ messages: [{ role: 'user', content: 'hello' }] }),
    ...(onAccountServed ? { onAccountServed } : {}),
  });
};

const executePriorityStream = async (
  planner: InMemoryRoutePlanner,
  requestId: string,
  onAccountServed?: (event: { type: 'account-served'; accountId: string }) => void,
) => {
  const plan = await planner.plan(SUBJECT, {
    requestedModel: 'gemini-4-hydrogen',
    policyOverride: priorityPolicyOverride,
  });
  return planner.executePriorityAccountPlan!(SUBJECT, plan.planRef, requestId, {
    dispatch: (attempt) => attempt.stream({ messages: [{ role: 'user', content: 'hello' }] }),
    ...(onAccountServed ? { onAccountServed } : {}),
  });
};

describe('cloud-code quota refusal under the 0.38.16 priority executor', () => {
  it('fails over to the second account in the same request and never reauths the quota-refused account', async () => {
    const { keyring, directory, planner } = await setup(new Set(['cc_primary']));
    const recover = vi.spyOn(directory, 'recoverSameAccountAttempt' as never);
    const served: { type: 'account-served'; accountId: string }[] = [];

    const result = await executePriority(planner, 'req-failover-1', (event) => { served.push(event); });

    expect(result.kind).toBe('served');
    if (result.kind === 'served') {
      expect(result.accountId).toBe('cc_secondary');
      expect((result.value as { text: string }).text).toBe('ok');
    }
    expect(served).toEqual([{ type: 'account-served', accountId: 'cc_secondary' }]);
    // A quota classification rotates; it must not enter the auth recovery
    // replay that exists only for definitive credential failures.
    expect(recover).not.toHaveBeenCalled();

    const persistedPrimary = await keyring.getSecret('sentropic-llm-mesh:cc_primary:public');
    expect(JSON.parse(persistedPrimary!).status).toBe('cooldown');
    expect(persistedPrimary).toContain('"status":"cooldown"');
    expect(persistedPrimary).toContain('"lastRateLimitRetryAfterMs":12000');
    expect(persistedPrimary).not.toContain('reauth_required');
    const persistedSecondary = await keyring.getSecret('sentropic-llm-mesh:cc_secondary:public');
    expect(JSON.parse(persistedSecondary!).status).toBe('active');

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics.filter((entry) => entry.code === 'rate-limited')
      .map((entry) => entry.transportProviderId)).toEqual(['cloud-code']);
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);
  });

  it('reports rate-limited accounts-exhausted (never reauth-required) when every account refuses with quota', async () => {
    const { keyring, directory, planner } = await setup(new Set(['cc_primary', 'cc_secondary']));
    const recover = vi.spyOn(directory, 'recoverSameAccountAttempt' as never);

    const result = await executePriority(planner, 'req-failover-2');

    expect(result).toMatchObject({
      kind: 'accounts-exhausted',
      classification: { reason: 'rate-limited', retryAfterMs: 12_000 },
    });
    expect(recover).not.toHaveBeenCalled();

    for (const accountId of ['cc_primary', 'cc_secondary']) {
      const persisted = await keyring.getSecret(`sentropic-llm-mesh:${accountId}:public`);
      expect(JSON.parse(persisted!).status).toBe('cooldown');
      expect(persisted).toContain('"status":"cooldown"');
      expect(persisted).not.toContain('reauth_required');
    }

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics.every((entry) => entry.code === 'rate-limited')).toBe(true);
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);
  });

  it('fails over on a streamed quota error event before any content commits', async () => {
    const { keyring, directory, planner } = await setup(new Set(['cc_primary']));
    const recover = vi.spyOn(directory, 'recoverSameAccountAttempt' as never);
    const served: { type: 'account-served'; accountId: string }[] = [];

    const result = await executePriorityStream(planner, 'req-failover-3', (event) => { served.push(event); });

    expect(result.kind).toBe('served');
    if (result.kind === 'served') {
      expect(result.accountId).toBe('cc_secondary');
      const deltas: string[] = [];
      for await (const event of result.value as AsyncIterable<{ type: string; data: { delta?: string } }>) {
        if (event.type === 'content_delta') deltas.push(event.data.delta ?? '');
      }
      expect(deltas.join('')).toBe('ok');
    }
    expect(served).toEqual([{ type: 'account-served', accountId: 'cc_secondary' }]);
    expect(recover).not.toHaveBeenCalled();

    const persistedPrimary = await keyring.getSecret('sentropic-llm-mesh:cc_primary:public');
    expect(JSON.parse(persistedPrimary!).status).toBe('cooldown');
    expect(persistedPrimary).not.toContain('reauth_required');
    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);
  });

  it('fails over on an SSE quota error carried by an HTTP 200 stream before any content commits', async () => {
    const { keyring, directory, planner } = await setup(new Set(['cc_primary']), 'sse-200');
    const recover = vi.spyOn(directory, 'recoverSameAccountAttempt' as never);
    const served: { type: 'account-served'; accountId: string }[] = [];

    const result = await executePriorityStream(planner, 'req-failover-4', (event) => { served.push(event); });

    expect(result.kind).toBe('served');
    if (result.kind === 'served') {
      expect(result.accountId).toBe('cc_secondary');
      const deltas: string[] = [];
      for await (const event of result.value as AsyncIterable<
        { type: string; data: { delta?: string } }
      >) {
        // The refused frame never reaches the client: it was consumed
        // before commitment, so the served stream carries only the
        // secondary's content.
        expect(event.type).not.toBe('error');
        if (event.type === 'content_delta') deltas.push(event.data.delta ?? '');
      }
      expect(deltas.join('')).toBe('ok');
    }
    expect(served).toEqual([{ type: 'account-served', accountId: 'cc_secondary' }]);
    // Quota evidence rotates; it must not spend the same-account auth
    // recovery that exists only for definitive credential failures.
    expect(recover).not.toHaveBeenCalled();

    const persistedPrimary = await keyring.getSecret('sentropic-llm-mesh:cc_primary:public');
    expect(JSON.parse(persistedPrimary!).status).toBe('cooldown');
    // The retry delay comes from the SSE frame's RetryInfo detail.
    expect(persistedPrimary).toContain('"lastRateLimitRetryAfterMs":7000');
    expect(persistedPrimary).not.toContain('reauth_required');
    const persistedSecondary = await keyring.getSecret('sentropic-llm-mesh:cc_secondary:public');
    expect(JSON.parse(persistedSecondary!).status).toBe('active');

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics.filter((entry) => entry.code === 'rate-limited')
      .map((entry) => entry.transportProviderId)).toEqual(['cloud-code']);
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);
  });
});
