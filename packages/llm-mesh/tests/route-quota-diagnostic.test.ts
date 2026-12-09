import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    // The reported delay decays against the remaining cooldown: right after
    // the refusal it is the provider ask (bounded below by a retryable 1s).
    expect(diagnostics[0]?.code).toBe('rate-limited');
    expect(diagnostics[0]?.transportProviderId).toBe('cloud-code');
    expect(diagnostics[0]?.retryAfterMs).toBeGreaterThan(0);
    expect(diagnostics[0]?.retryAfterMs).toBeLessThanOrEqual(30_000);
    expect(diagnostics[0]?.retryAfter).toBe(30);
    expect(diagnostics.some((entry) => entry.code === 'reauth-required')).toBe(false);

    // The planner's no-route diagnostic carries the quota code, not reauth-required.
    await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
      code: 'no-route',
      diagnostic: {
        code: 'rate-limited', transportProviderId: 'cloud-code',
        retryAfterMs: expect.any(Number), retryAfter: 30,
      },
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

  it('clamps an oversized coordinator retry delay so the account never wedges in cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const attempt = await planner.prepareAttempt(
        SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-clamp', 0,
      );
      // 9e15 ms overflows the ECMAScript Date range: an unclamped value
      // would make cooldownUntil an Invalid Date and wedge the account.
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 9e15, healthScope: 'provider-model',
      });

      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('rate-limited');
      expect(diagnostics[0]?.retryAfterMs).toBe(15 * 60 * 1_000);
      expect(diagnostics[0]?.retryAfter).toBe(900);

      // The clamped cooldown expires and the account routes again.
      vi.setSystemTime(new Date('2026-12-08T12:16:00.000Z'));
      const recovered = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      expect(recovered.candidateRefs.length).toBeGreaterThan(0);
      const diagnosticsAfterRecovery = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnosticsAfterRecovery.some((entry) => entry.code === 'rate-limited')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('decays the reported retry delay against the remaining cooldown and clears it on success', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const attempt = await planner.prepareAttempt(
        SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-decay', 0,
      );
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 600_000, healthScope: 'provider-model',
      });

      // One second before expiry the wire Retry-After tracks the remaining
      // cooldown, not the stale initial 600s ask.
      vi.setSystemTime(new Date('2026-12-08T12:09:59.000Z'));
      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('rate-limited');
      expect(diagnostics[0]?.retryAfterMs).toBe(1_000);
      expect(diagnostics[0]?.retryAfter).toBe(1);

      // After recovery a successful attempt clears the rate-limited note.
      vi.setSystemTime(new Date('2026-12-08T12:10:01.000Z'));
      const recovered = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const retry = await planner.prepareAttempt(
        SUBJECT, recovered.planRef, recovered.candidateRefs[0]!, 'req-decay-2', 0,
      );
      await retry.complete();
      const diagnosticsAfterSuccess = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnosticsAfterSuccess.some((entry) => entry.code === 'rate-limited')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never reports a non-quota cooldown as rate-limited', async () => {
    const service = newService();
    // A cooldown restored without a rate-limit note (5xx backoff, transient
    // refresh cooldown, legacy record) must not claim the quota code.
    service.registerAccount({
      accountId: 'cc-backoff',
      targetProviderId: 'gemini',
      transportProviderId: 'cloud-code',
      accessToken: 'secret-access-token',
      status: 'cooldown',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
      modelIds: ['gemini-4-hydrogen'],
      expiresAt: '2099-01-01T00:00:00.000Z',
      enrollmentCompletedAt: '2026-08-01T00:00:00Z',
      ownerScopeRef: 'owner-a',
    });
    const directory = service.createRouteDirectory(noopRuntime());

    const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
    expect(diagnostics).toHaveLength(0);
  });

  it('orders a transient rate-limited seat ahead of a long-dead reauth-required seat regardless of registration order', async () => {
    for (const order of [['dead', 'throttled'], ['throttled', 'dead']] as const) {
      const service = newService();
      for (const accountId of order) {
        service.registerAccount({
          accountId,
          targetProviderId: 'gemini',
          transportProviderId: 'cloud-code',
          accessToken: 'secret-access-token',
          status: accountId === 'dead' ? 'reauth_required' : 'active',
          modelIds: ['gemini-4-hydrogen'],
          ...(accountId === 'dead'
            ? { expiresAt: '2020-01-01T00:00:00.000Z' }
            : { expiresAt: '2099-01-01T00:00:00.000Z' }),
          enrollmentCompletedAt: '2026-08-01T00:00:00Z',
          ownerScopeRef: 'owner-a',
        });
      }
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const attempt = await planner.prepareAttempt(
        SUBJECT, plan.planRef, plan.candidateRefs[0]!, `req-order-${order[0]}`, 0,
      );
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 30_000, healthScope: 'provider-model',
      });

      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics.map((entry) => entry.code)).toEqual(['rate-limited', 'reauth-required']);
      // The thrown RoutePlanError carries the same ranked array (not just
      // the singular head): a reauth-required seat registered first must
      // never surface ahead of the rate-limited entry.
      const planError = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })
        .then(() => null, (err: unknown) => err);
      expect(planError).toMatchObject({
        code: 'no-route',
        diagnostic: { code: 'rate-limited', transportProviderId: 'cloud-code' },
      });
      expect(
        (planError as { diagnostics?: Array<{ code?: string }> }).diagnostics
          ?.map((entry) => entry.code),
      ).toEqual(['rate-limited', 'reauth-required']);
      await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
        code: 'no-route',
        diagnostic: { code: 'rate-limited', transportProviderId: 'cloud-code' },
      });
    }
  });

  it('breaks rate-limited ties on code-unit account order, never locale collation', async () => {
    // Two seats on the same transport with the identical cooldown horizon:
    // the tie-break must be the account id by code-unit order ("cc-A"
    // before "cc-a"), not the host locale's collation (which orders
    // "cc-a" before "cc-A"), not the accountsMap insertion order, and not
    // the retry delay. The symmetric assignment proves it: whichever
    // delay cc-A carries, cc-A sorts first. A frozen fake clock keeps
    // both horizons exactly tied with no live wall-clock dependency.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const until = '2026-12-08T12:01:00.000Z';
      const assignments = [
        [['cc-a', 30_000], ['cc-A', 45_000]],
        [['cc-a', 45_000], ['cc-A', 30_000]],
      ] as const;
      const expected = [[45_000, 30_000], [30_000, 45_000]] as const;
      for (let index = 0; index < assignments.length; index += 1) {
        const service = newService();
        for (const [accountId, retryAfterMs] of assignments[index]!) {
          service.registerAccount({
            accountId,
            targetProviderId: 'gemini',
            transportProviderId: 'cloud-code',
            accessToken: 'secret-access-token',
            status: 'cooldown',
            cooldownUntil: until,
            lastRateLimitRetryAfterMs: retryAfterMs,
            modelIds: ['gemini-4-hydrogen'],
            expiresAt: '2099-01-01T00:00:00.000Z',
            enrollmentCompletedAt: '2026-08-01T00:00:00Z',
            ownerScopeRef: 'owner-a',
          });
        }
        const directory = service.createRouteDirectory(noopRuntime());

        const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
        expect(diagnostics).toHaveLength(2);
        expect(diagnostics.map((entry) => entry.retryAfterMs)).toEqual([...expected[index]!]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('never lets the pre-loop reenrollment diagnostic shadow a ranked rate-limited entry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      // A codex seat without an owner scope triggers the pre-loop
      // reenrollment-required diagnostic, collected before the ranked
      // per-account entries.
      service.registerAccount({
        accountId: 'codex-no-owner',
        targetProviderId: 'openai',
        transportProviderId: 'codex',
        accessToken: 'secret-access-token',
        status: 'active',
        modelIds: ['gpt-5.6-sol'],
        expiresAt: '2099-01-01T00:00:00.000Z',
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
      });
      service.registerAccount({
        accountId: 'cc-throttled',
        targetProviderId: 'gemini',
        transportProviderId: 'cloud-code',
        accessToken: 'secret-access-token',
        status: 'cooldown',
        cooldownUntil: '2026-12-08T12:01:00.000Z',
        rateLimitUntil: '2026-12-08T12:01:00.000Z',
        explicitRetryUntil: '2026-12-08T12:01:00.000Z',
        lastRateLimitRetryAfterMs: 60_000,
        modelIds: ['gemini-4-hydrogen'],
        expiresAt: '2099-01-01T00:00:00.000Z',
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        ownerScopeRef: 'owner-a',
      });
      const directory = service.createRouteDirectory(noopRuntime());

      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics.map((entry) => entry.code)).toEqual([
        'rate-limited', 'reenrollment-required',
      ]);
      expect(diagnostics[0]?.retryAfterMs).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });
  it('supersedes a stale rate-limited diagnostic with a later auth failure on the same account', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const attempt = await planner.prepareAttempt(
        SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-supersede', 0,
      );
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 60_000, healthScope: 'provider-model',
      });
      const quotaDiagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(quotaDiagnostics[0]?.code).toBe('rate-limited');

      vi.setSystemTime(new Date('2026-12-08T12:01:01.000Z'));
      const recovered = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const retry = await planner.prepareAttempt(
        SUBJECT, recovered.planRef, recovered.candidateRefs[0]!, 'req-supersede-2', 0,
      );
      await retry.recordOutcome({ reason: 'auth-failed', retryable: false, healthScope: 'account' });

      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('reauth-required');
      await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
        code: 'no-route',
        diagnostic: { code: 'reauth-required', transportProviderId: 'cloud-code' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps reporting the rate limit when a concurrent sibling lease succeeds during the quota cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      // Two in-flight leases on the same seat, exactly like burst traffic
      // that triggers a 429: the sibling completes after the refusal.
      const plan1 = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const throttled = await planner.prepareAttempt(
        SUBJECT, plan1.planRef, plan1.candidateRefs[0]!, 'req-cc-1', 0,
      );
      const plan2 = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const sibling = await planner.prepareAttempt(
        SUBJECT, plan2.planRef, plan2.candidateRefs[0]!, 'req-cc-2', 0,
      );

      await throttled.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 60_000, healthScope: 'provider-model',
      });
      await sibling.complete();

      // The sibling's success must not strip the retry note: the seat keeps
      // its 429 diagnostic (never a bare 503) for the rest of the cooldown.
      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('rate-limited');
      expect(diagnostics[0]?.retryAfterMs).toBe(60_000);
      expect(diagnostics[0]?.retryAfter).toBe(60);
      await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
        code: 'no-route',
        diagnostic: { code: 'rate-limited', transportProviderId: 'cloud-code' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps reporting the rate limit when a concurrent sibling lease fails during the quota cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan1 = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const throttled = await planner.prepareAttempt(
        SUBJECT, plan1.planRef, plan1.candidateRefs[0]!, 'req-cc-3', 0,
      );
      const plan2 = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const sibling = await planner.prepareAttempt(
        SUBJECT, plan2.planRef, plan2.candidateRefs[0]!, 'req-cc-4', 0,
      );

      await throttled.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 60_000, healthScope: 'provider-model',
      });
      await sibling.recordOutcome({
        reason: 'network-unavailable', retryable: true, healthScope: 'route',
      });

      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('rate-limited');
      expect(diagnostics[0]?.retryAfterMs).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the explicit provider delay when a late headerless sibling extends the rate window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan1 = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const throttled = await planner.prepareAttempt(
        SUBJECT, plan1.planRef, plan1.candidateRefs[0]!, 'req-cc-hdr-1', 0,
      );
      const plan2 = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const sibling = await planner.prepareAttempt(
        SUBJECT, plan2.planRef, plan2.candidateRefs[0]!, 'req-cc-hdr-2', 0,
      );

      await throttled.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 120_000, healthScope: 'provider-model',
      });
      // 65s later the headerless sibling refusal extends the window by
      // the 60s default; the provider's explicit 120s ask must still
      // govern the reported Retry-After (54s remaining at +66s).
      vi.setSystemTime(new Date('2026-12-08T12:01:05.000Z'));
      await sibling.recordOutcome({
        reason: 'rate-limited', retryable: true, healthScope: 'provider-model',
      });

      vi.setSystemTime(new Date('2026-12-08T12:01:06.000Z'));
      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.code).toBe('rate-limited');
      expect(diagnostics[0]?.retryAfterMs).toBe(54_000);
      expect(diagnostics[0]?.retryAfter).toBe(54);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops reporting rate-limited once the quota window ends inside a longer non-quota cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      // State a short sibling rate limit leaves inside a 600s non-quota
      // cooldown: the quota window ends at +2s, the cooldown at +600s.
      service.registerAccount({
        accountId: 'cc-backoff',
        targetProviderId: 'gemini',
        transportProviderId: 'cloud-code',
        accessToken: 'secret-access-token',
        status: 'cooldown',
        cooldownUntil: '2026-12-08T12:10:00.000Z',
        rateLimitUntil: '2026-12-08T12:00:02.000Z',
        explicitRetryUntil: '2026-12-08T12:00:02.000Z',
        lastRateLimitRetryAfterMs: 2_000,
        modelIds: ['gemini-4-hydrogen'],
        expiresAt: '2099-01-01T00:00:00.000Z',
        enrollmentCompletedAt: '2026-08-01T00:00:00Z',
        ownerScopeRef: 'owner-a',
      });
      const directory = service.createRouteDirectory(noopRuntime());

      const duringQuota = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(duringQuota).toHaveLength(1);
      expect(duringQuota[0]?.code).toBe('rate-limited');
      expect(duringQuota[0]?.retryAfterMs).toBe(2_000);

      vi.setSystemTime(new Date('2026-12-08T12:00:03.000Z'));
      const afterQuota = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(afterQuota).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not misreport a fresh non-quota failure after the quota cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const throttled = await planner.prepareAttempt(
        SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-exp-1', 0,
      );
      await throttled.recordOutcome({
        reason: 'rate-limited', retryable: true, retryAfterMs: 60_000, healthScope: 'provider-model',
      });

      vi.setSystemTime(new Date('2026-12-08T12:01:01.000Z'));
      const recovered = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const retry = await planner.prepareAttempt(
        SUBJECT, recovered.planRef, recovered.candidateRefs[0]!, 'req-exp-2', 0,
      );
      await retry.recordOutcome({
        reason: 'network-unavailable', retryable: true, healthScope: 'route',
      });

      const diagnostics = await directory.listDiagnostics?.(SUBJECT) ?? [];
      expect(diagnostics.some((entry) => entry.code === 'rate-limited')).toBe(false);
      expect((await service.listAccounts('owner-a'))[0]?.status).not.toBe('cooldown');
      expect((await service.listAccounts('owner-a'))[0]?.status).not.toBe('reauth_required');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a model-scoped rate limit recoverable after the default cooldown when no delay was given', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    try {
      const service = newService();
      registerActiveCloudCodeAccount(service);
      const directory = service.createRouteDirectory(noopRuntime());
      const planner = new InMemoryRoutePlanner({ directory });

      const plan = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      const attempt = await planner.prepareAttempt(
        SUBJECT, plan.planRef, plan.candidateRefs[0]!, 'req-default', 0,
      );
      await attempt.recordOutcome({
        reason: 'rate-limited', retryable: true, healthScope: 'provider-model',
      });
      await expect(planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' })).rejects.toMatchObject({
        code: 'no-route',
      });

      // No provider delay means the 60s default cooldown; after it the
      // account routes again — never a permanent wedge.
      vi.setSystemTime(new Date('2026-12-08T12:01:00.000Z'));
      const recovered = await planner.plan(SUBJECT, { requestedModel: 'gemini-4-hydrogen' });
      expect(recovered.candidateRefs.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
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

  it('classifies an in-stream SSE 403 ErrorInfo quota reason without a status as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":403,"message":"The request is being throttled",'
          + '"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"RATE_LIMIT_EXCEEDED"}]}}\n\n',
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
      message: 'The request is being throttled',
      statusCode: 429,
    }]);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 429 }]);
  });

  it('classifies an in-stream SSE usageLimits servingLimitExceeded error as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":403,"message":"Usage limit exceeded",'
          + '"errors":[{"domain":"usageLimits","reason":"servingLimitExceeded",'
          + '"message":"Usage limit exceeded"}]}}\n\n',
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
      message: 'Usage limit exceeded',
      statusCode: 429,
    }]);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 429 }]);
  });

  it('classifies an in-stream SSE code 429 without a status as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":429,"message":"Too Many Requests"}}\n\n',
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
      message: 'Too Many Requests',
      statusCode: 429,
    }]);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 429 }]);
  });

  it('records an in-stream SSE UNAUTHENTICATED error as auth_failed, even with stray quota metadata', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":401,"status":"UNAUTHENTICATED","message":"quota token expired"}}\n\n',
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
      code: 'auth_failed',
      message: 'quota token expired',
      statusCode: 401,
    }]);
    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 401 }]);
  });

  it('records an in-stream SSE 401 carrying a quota ErrorInfo reason as auth_failed (401 always wins)', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"code":401,"message":"Token expired",'
          + '"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo",'
          + '"reason":"RATE_LIMIT_EXCEEDED"}]}}\n\n',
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
      code: 'auth_failed',
      message: 'Token expired',
      statusCode: 401,
    }]);
    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 401 }]);
  });

});

describe('cloud-code transport SSE terminal-error outcome recording', () => {
  const sseErrorFrame = (retryDelay?: string) => `data: ${JSON.stringify({
    error: {
      code: 429,
      message: 'Quota exceeded',
      status: 'RESOURCE_EXHAUSTED',
      ...(retryDelay
        ? { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] }
        : {}),
    },
  })}\n\n`;

  it('records the rate_limited outcome when the consumer breaks at the error yield', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseErrorFrame()));
        controller.enqueue(new TextEncoder().encode(
          'data: {"candidates":[{"content":{"parts":[{"text":"late"}]}}]}\n\n',
        ));
        controller.close();
      },
    });
    const mockFetch = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const adapter = new CloudCodeProviderAdapter(mockFetch as unknown as typeof fetch);
    const events: unknown[] = [];
    for await (const event of adapter.execute(
      acquisition,
      { modelId: 'gemini-4-hydrogen', contents: [] } as ProviderRequest,
      new AbortController().signal,
    )) {
      events.push(event);
      if ((event as { kind?: string }).kind === 'error') break;
    }

    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: 'Quota exceeded',
      statusCode: 429,
    }]);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 429 }]);
  });

  // Physical abort wiring: a real fetch body errors its ReadableStream
  // with an AbortError when the signal fires and rejects pending reads.
  // The mock fetch reproduces exactly that mechanism on the signal it
  // receives, instead of enqueueing frames after the abort behind a timer.
  const abortableSse = () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const sse = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    let resolveWired: () => void = () => {};
    const wired = new Promise<void>((resolve) => { resolveWired = resolve; });
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        try {
          streamController?.error(new DOMException('The operation was aborted', 'AbortError'));
        } catch {
          // Already errored or closed: the abort error lands once.
        }
      });
      resolveWired();
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    return {
      mockFetch,
      wired,
      enqueue: (chunk: string) => {
        streamController?.enqueue(new TextEncoder().encode(chunk));
      },
    };
  };

  it('records the rate_limited outcome when abort errors the stream after the error frame', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const { mockFetch, wired, enqueue } = abortableSse();
    const controller = new AbortController();
    const adapter = new CloudCodeProviderAdapter(mockFetch as unknown as typeof fetch);
    const iterator = adapter.execute(
      acquisition,
      { modelId: 'gemini-4-hydrogen', contents: [] } as ProviderRequest,
      controller.signal,
    )[Symbol.asyncIterator]();

    const firstPromise = iterator.next();
    await wired;
    enqueue(sseErrorFrame('30s'));
    const first = await firstPromise;
    expect(first.value).toMatchObject({
      kind: 'error', code: 'rate_limited', retryAfterMs: 30_000,
    });

    // The consumer aborts after the terminal frame was delivered: the
    // physical body errors with AbortError, and the decoded rate limit
    // must still be recorded exactly once.
    controller.abort();
    const after = await iterator.next();
    expect(after.done).toBe(true);
    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 429,
      retryAfterMs: 30_000,
    }]);
  });

  it('records no outcome when abort errors the stream before any error frame', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const { mockFetch, wired } = abortableSse();
    const controller = new AbortController();
    const adapter = new CloudCodeProviderAdapter(mockFetch as unknown as typeof fetch);
    const iterator = adapter.execute(
      acquisition,
      { modelId: 'gemini-4-hydrogen', contents: [] } as ProviderRequest,
      controller.signal,
    )[Symbol.asyncIterator]();

    const pending = iterator.next();
    await wired;
    // Real fetch semantics: aborting errors the body stream, rejecting
    // the pending reader.read() with AbortError. A clean abort records
    // no outcome and releases the lease untouched.
    controller.abort();
    const first = await pending;
    expect(first.done).toBe(true);
    expect(outcomes).toEqual([]);
  });

  it('keeps a terminal in-stream quota error after partial content chunks as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n',
        ));
        controller.enqueue(new TextEncoder().encode(sseErrorFrame('30s')));
        controller.close();
      },
    });
    const mockFetch = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(events).toEqual([
      { kind: 'content', delta: 'hi' },
      {
        kind: 'error',
        code: 'rate_limited',
        message: 'Quota exceeded',
        statusCode: 429,
        retryAfterMs: 30_000,
      },
    ]);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 429, retryAfterMs: 30_000,
    }]);
  });

  it('keeps a single rate_limited error event when the stream resets after the error frame', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const sse = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode(sseErrorFrame('30s')));
      },
    });
    const mockFetch = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const adapter = new CloudCodeProviderAdapter(mockFetch as unknown as typeof fetch);
    const iterator = adapter.execute(
      acquisition,
      { modelId: 'gemini-4-hydrogen', contents: [] } as ProviderRequest,
      new AbortController().signal,
    )[Symbol.asyncIterator]();
    const terminal = await iterator.next();
    expect(terminal.value).toMatchObject({ kind: 'error', code: 'rate_limited' });

    // A socket teardown (HTTP/2 RST_STREAM) racing the already delivered
    // terminal error surfaces physically as controller.error() on the
    // response body stream: it must not pollute the recorded rate limit
    // with stream_error nor emit a second terminal error event. (The
    // consumer-side iterator.throw() mock this replaces could not occur
    // on a real fetch body.)
    streamController!.error(new Error('HTTP/2 stream reset'));
    const after = await iterator.next();

    expect(after.done).toBe(true);
    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 429,
      retryAfterMs: 30_000,
    }]);
  });
});

describe('cloud-code transport real Google 403 quota wire formats', () => {
  // OnePlatform / Service Control answers quota as HTTP 403 with the
  // canonical 403 status PERMISSION_DENIED and the quota signal in an
  // ErrorInfo detail. The ErrorInfo reason must win over the 403 status.
  it('classifies a 403 PERMISSION_DENIED carrying an ErrorInfo quota reason as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'The request is being throttled for this caller',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'RATE_LIMIT_EXCEEDED',
          domain: 'cloudcode-pa.googleapis.com',
        }],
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

  it.each([
    'RATE_LIMIT_EXCEEDED',
    'RESOURCE_EXHAUSTED',
    'QUOTA_EXCEEDED',
    'USAGE_LIMIT_EXCEEDED',
    'TOO_MANY_REQUESTS',
    'USER_RATE_LIMIT_EXCEEDED',
    'DAILY_LIMIT_EXCEEDED',
    'SERVING_LIMIT_EXCEEDED',
  ] as const)(
    'classifies a 403 PERMISSION_DENIED with the ErrorInfo reason %s as rate_limited',
    async (reason) => {
      const { acquisition, outcomes } = createMockAcquisition();
      const mockFetch = vi.fn(async () => new Response(JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason,
            domain: 'cloudcode-pa.googleapis.com',
          }],
        },
      }), { status: 403 }));

      await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

      expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
    },
  );

  it.each([
    'rateLimitExceeded',
    'userRateLimitExceeded',
    'quotaExceeded',
    'dailyLimitExceeded',
    'servingLimitExceeded',
  ] as const)(
    'classifies a Google JSON REST 403 usageLimits errors[] reason %s as rate_limited',
    async (reason) => {
      const { acquisition, outcomes } = createMockAcquisition();
      const mockFetch = vi.fn(async () => new Response(JSON.stringify({
        error: {
          code: 403,
          message: 'Rate limit exceeded',
          errors: [{ domain: 'usageLimits', reason, message: 'Rate limit exceeded' }],
        },
      }), { status: 403, headers: { 'Retry-After': '5' } }));

      await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

      expect(outcomes).toEqual([{
        status: 'rate_limited',
        providerStatusCode: 403,
        retryAfterMs: 5_000,
      }]);
    },
  );

  it('classifies a 403 whose body carries code 429 without a status as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 429, message: 'Too many requests to this resource' },
    }), { status: 403 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
  });

  it('classifies an array-wrapped 403 RESOURCE_EXHAUSTED body as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify([{
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded for quota metric "GenerateRequests"',
      },
    }]), { status: 403, headers: { 'Retry-After': '12' } }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 403,
      retryAfterMs: 12_000,
    }]);
  });

  it('classifies an SSE-framed 403 RESOURCE_EXHAUSTED body as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(
      `data: ${JSON.stringify({
        error: {
          code: 403,
          status: 'RESOURCE_EXHAUSTED',
          message: 'Quota exceeded for quota metric "GenerateRequests"',
        },
      })}\n\n`,
      { status: 403, headers: { 'Retry-After': '12' } },
    ));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 403,
      retryAfterMs: 12_000,
    }]);
  });

  it('classifies a multi-frame SSE 403 body (error event then data: [DONE]) as rate_limited', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const errorFrame = JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'The request is being throttled for this caller',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'RATE_LIMIT_EXCEEDED',
          domain: 'cloudcode-pa.googleapis.com',
        }],
      },
    });
    const mockFetch = vi.fn(async () => new Response(
      `data: ${errorFrame}\n\ndata: [DONE]\n\n`,
      { status: 403, headers: { 'Retry-After': '12' } },
    ));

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

  it('keeps the RetryInfo delay from a multi-frame SSE 429 body ending in data: [DONE]', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const errorFrame = JSON.stringify({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '30s',
        }],
      },
    });
    const mockFetch = vi.fn(async () => new Response(
      `data: ${errorFrame}\n\ndata: [DONE]\n\n`,
      { status: 429 },
    ));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited',
      providerStatusCode: 429,
      retryAfterMs: 30_000,
    }]);
  });

  it('finds the quota error frame after a leading non-error metadata frame in a CRLF SSE body', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const body = ': keep-alive\r\n'
      + 'event: metadata\r\n'
      + 'data: {"metadata":{}}\r\n'
      + '\r\n'
      + 'event: error\r\n'
      + 'data: {"error":{"code":403,"status":"PERMISSION_DENIED",'
      + '"message":"The request is being throttled for this caller","details":\r\n'
      + 'data: [{"@type":"type.googleapis.com/google.rpc.ErrorInfo",'
      + '"reason":"RATE_LIMIT_EXCEEDED"}]}}\r\n'
      + '\r\n'
      + 'data: [DONE]\r\n\r\n';
    const mockFetch = vi.fn(async () => new Response(body, {
      status: 403, headers: { 'Retry-After': '12' },
    }));

    const events = await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 12_000,
    }]);
    expect(events).toEqual([{
      kind: 'error',
      code: 'rate_limited',
      message: expect.stringContaining('rate limit'),
      statusCode: 403,
      retryAfterMs: 12_000,
    }]);
  });

  it('scans a multi-element array body for the quota error record', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify([
      { metadata: {} },
      {
        error: {
          code: 403,
          status: 'RESOURCE_EXHAUSTED',
          message: 'Quota exceeded for quota metric "GenerateRequests"',
        },
      },
    ]), { status: 403, headers: { 'Retry-After': '12' } }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 12_000,
    }]);
  });

  it('rejects a nested array body instead of unwrapping it twice', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify([[{
      error: { code: 403, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
    }]]), { status: 403, headers: { 'Retry-After': '12' } }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
  });

  it.each([
    'USER_PROJECT_DENIED',
    'CONSUMER_INVALID',
    'SERVICE_DISABLED',
    'IAM_PERMISSION_DENIED',
    'BILLING_DISABLED',
  ] as const)(
    'keeps a 403 PERMISSION_DENIED with the non-quota ErrorInfo reason %s as auth_failed',
    async (reason) => {
      const { acquisition, outcomes } = createMockAcquisition();
      const mockFetch = vi.fn(async () => new Response(JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'The caller does not have permission',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason,
            domain: 'cloudcode-pa.googleapis.com',
          }],
        },
      }), { status: 403 }));

      await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

      expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
    },
  );

  it('keeps a 401 whose body carries code 429 as auth_failed (401 always wins)', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Token expired' },
    }), { status: 401 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 401 }]);
  });

  it('keeps a 403 UNAUTHENTICATED body with a quota ErrorInfo reason as auth_failed', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        status: 'UNAUTHENTICATED',
        message: 'Request had invalid authentication credentials',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'RATE_LIMIT_EXCEEDED',
        }],
      },
    }), { status: 403 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
  });

  it('ignores a quota reason on a details entry that is not a google.rpc.ErrorInfo', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.BadRequest',
          reason: 'RATE_LIMIT_EXCEEDED',
        }],
      },
    }), { status: 403 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
  });

  it('ignores a camelCase quota reason on a non-usageLimits errors[] domain', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 403,
        errors: [{ domain: 'global', reason: 'rateLimitExceeded' }],
      },
    }), { status: 403 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
  });

  it('keeps a non-JSON array-wrapped 403 without quota evidence as auth_failed', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    const mockFetch = vi.fn(async () => new Response('[{"unrelated": true}]', { status: 403 }));

    await runAdapter(mockFetch as unknown as typeof fetch, acquisition);

    expect(outcomes).toEqual([{ status: 'auth_failed', providerStatusCode: 403 }]);
  });
});

describe('cloud-code transport retry-delay bounds', () => {
  const NOW_ISO = '2026-12-08T12:00:00.000Z';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_ISO));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const quota403Fetch = (body: string, headers?: Record<string, string>) =>
    vi.fn(async () => new Response(body, { status: 403, ...(headers ? { headers } : {}) }));

  const quotaBody = JSON.stringify({
    error: { code: 403, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
  });

  it.each([
    ['12', 12_000],
    ['012', 12_000],
    ['1', 1_000],
  ])('parses a numeric Retry-After delay-seconds %s into ms', async (header, expectedMs) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: expectedMs,
    }]);
  });

  it.each([
    ['12.5'],
    ['500ms'],
    ['-5'],
    ['0'],
    ['abc'],
    [''],
  ])('rejects a malformed Retry-After %s so the default cooldown applies', async (header) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
  });

  it.each([
    ['99999999'],
    ['9000000000000'],
    ['123456789012345678901234567890'],
  ])('clamps an oversized Retry-After %s to the 15-minute account cooldown ceiling', async (header) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 15 * 60 * 1_000,
    }]);
  });

  it.each([
    ['306 nines', '9'.repeat(306)],
    ['400 nines', '9'.repeat(400)],
    ['309-digit integer', '1' + '0'.repeat(308)],
  ])('clamps an IEEE-754 overflowing Retry-After (%s) to the 15-minute ceiling', async (_label, header) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 15 * 60 * 1_000,
    }]);
  });

  it.each([
    ['1.2.30'],
    ['retry 1/1/2028'],
    ['tue, 08 dec 2026 12:05:00 gmt'],
  ])('rejects a non-HTTP-date Retry-After %s that V8 Date.parse would accept', async (header) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
  });

  it.each([
    ['Tuesday, 08-Dec-26 12:05:00 GMT'],
    ['Tue Dec  8 12:05:00 2026'],
  ])('parses the RFC 9110 obsolete HTTP-date form %s as a future date', async (header) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 5 * 60 * 1_000,
    }]);
  });

  it.each([
    ['Thursday, 01-Jan-70 00:00:00 GMT'],
    ['Friday, 08-Dec-99 12:05:00 GMT'],
    ['Tue, 31 Feb 2026 12:05:00 GMT'],
    ['Tue, 08 Dec 2026 25:05:00 GMT'],
    ['Tue, 08 Dec 2026 12:60:00 GMT'],
  ])('rejects a past-year or calendar-invalid HTTP-date Retry-After %s', async (header) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(quotaBody, { 'Retry-After': header }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
  });

  it('parses an asctime-date Retry-After in UTC even on a UTC-negative host', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Montreal';
    try {
      const { acquisition, outcomes } = createMockAcquisition();
      await runAdapter(
        quota403Fetch(quotaBody, { 'Retry-After': 'Tue Dec  8 12:05:00 2026' }) as unknown as typeof fetch,
        acquisition,
      );
      expect(outcomes).toEqual([{
        status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 5 * 60 * 1_000,
      }]);
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('clamps an IEEE-754 overflowing RetryInfo retryDelay to the 15-minute ceiling', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: `${'9'.repeat(400)}.5s`,
        }],
      },
    })) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 15 * 60 * 1_000,
    }]);
  });

  it('parses a future IMF-fixdate Retry-After as the delay from now', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(
      quota403Fetch(quotaBody, { 'Retry-After': 'Tue, 08 Dec 2026 12:05:00 GMT' }) as unknown as typeof fetch,
      acquisition,
    );
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 5 * 60 * 1_000,
    }]);
  });

  it('rejects a past IMF-fixdate Retry-After (clock-skewed) so the default cooldown applies', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(
      quota403Fetch(quotaBody, { 'Retry-After': 'Tue, 08 Dec 2026 11:00:00 GMT' }) as unknown as typeof fetch,
      acquisition,
    );
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
  });

  it('parses a future ISO datetime Retry-After as a date, never prefix-digits', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(
      quota403Fetch(quotaBody, { 'Retry-After': '2026-12-08T12:02:30Z' }) as unknown as typeof fetch,
      acquisition,
    );
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 150_000,
    }]);
  });

  it.each([
    ['12.5s', 12_500],
    ['0.250000000s', 250],
    ['0.0004s', 1],
    ['30s', 30_000],
  ])('parses a google.rpc.RetryInfo retryDelay %s from the body without a Retry-After header', async (delay, expectedMs) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: delay,
        }],
      },
    })) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: expectedMs,
    }]);
  });

  it.each([
    ['0s'],
    ['-1s'],
    ['abc'],
    ['12.5'],
  ])('rejects a malformed RetryInfo retryDelay %s so the default cooldown applies', async (delay) => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: delay,
        }],
      },
    })) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{ status: 'rate_limited', providerStatusCode: 403 }]);
  });

  it('clamps a daily RetryInfo retryDelay to the 15-minute account cooldown ceiling', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Daily quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '86400s',
        }],
      },
    })) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 15 * 60 * 1_000,
    }]);
  });

  it('prefers the Retry-After header over a RetryInfo retryDelay in the body', async () => {
    const { acquisition, outcomes } = createMockAcquisition();
    await runAdapter(quota403Fetch(JSON.stringify({
      error: {
        code: 403,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '30s',
        }],
      },
    }), { 'Retry-After': '20' }) as unknown as typeof fetch, acquisition);
    expect(outcomes).toEqual([{
      status: 'rate_limited', providerStatusCode: 403, retryAfterMs: 20_000,
    }]);
  });
});
