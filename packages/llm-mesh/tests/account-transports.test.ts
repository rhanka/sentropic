import { describe, expect, it } from 'vitest';

import {
  AccountTransportAcquireError,
  InMemoryAccountTransportCoordinator,
} from '../src/account-transports.js';

describe('affinity lease vs planner re-route', () => {
  it('yields a stale affinity lease when the planner pins a different account (live fallback)', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator(accounts);

    const first = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      affinityKey: 'session-1',
      requestId: 'req_1',
      now: '2026-06-16T12:00:00.000Z',
    });
    const firstAccount = first.lease.accountId;
    const other = firstAccount === 'codex-a' ? 'codex-b' : 'codex-a';

    // Planner re-routed after an account-scoped failure: same affinity key,
    // explicit pin on the surviving account. Must serve it, not throw on the
    // stale lease.
    const second = await coordinator.acquire({
      accountId: other,
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      affinityKey: 'session-1',
      requestId: 'req_2',
      now: '2026-06-16T12:01:00.000Z',
    });

    expect(second.lease.accountId).toBe(other);
    expect(second.material.accountId).toBe(other);

    // The replaced lease is gone: a follow-up unpinned acquire under the same
    // key serves the pinned account (no shadow state).
    const third = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      affinityKey: 'session-1',
      requestId: 'req_3',
      now: '2026-06-16T12:02:00.000Z',
    });
    expect(third.lease.accountId).toBe(other);
  });
});

const accounts = [
  {
    accountId: 'codex-a',
    accountLabel: 'Codex A',
    targetProviderId: 'openai' as const,
    transportProviderId: 'codex' as const,
    accessToken: 'token-a',
  },
  {
    accountId: 'codex-b',
    accountLabel: 'Codex B',
    targetProviderId: 'openai' as const,
    transportProviderId: 'codex' as const,
    accessToken: 'token-b',
  },
];

describe('InMemoryAccountTransportCoordinator', () => {
  it('keeps the same account and stable runtime session for an affinity key', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator(accounts);

    const first = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:abc',
      requestId: 'req_1',
      now: '2026-06-16T12:00:00.000Z',
    });
    await first.recordOutcome({ status: 'success' });

    const second = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:abc',
      requestId: 'req_2',
      now: '2026-06-16T12:01:00.000Z',
    });

    expect(second.lease.accountId).toBe(first.lease.accountId);
    expect(second.runtime.stableSessionId).toBe(first.runtime.stableSessionId);
    expect(second.descriptor).toMatchObject({
      sourceType: 'account-transport',
      accountProviderId: 'codex',
      accountId: first.lease.accountId,
    });
  });

  it('balances new sessions across accounts by current and historical load', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator(accounts);

    const first = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:a',
      requestId: 'req_a',
    });
    await first.recordOutcome({ status: 'success' });

    const second = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:b',
      requestId: 'req_b',
    });

    expect(new Set([first.lease.accountId, second.lease.accountId])).toEqual(
      new Set(['codex-a', 'codex-b']),
    );
  });

  it('selects the most recently enrolled eligible account for a new affinity', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([
      { ...accounts[0], priority: 100, enrollmentCompletedAt: '2026-08-01T00:00:00Z' },
      { ...accounts[1], priority: 0, enrollmentCompletedAt: '2026-08-02T00:00:00Z' },
    ]);

    const acquisition = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      affinityKey: 'new-session',
      now: '2026-08-03T00:00:00Z',
    });

    expect(acquisition.lease.accountId).toBe('codex-b');
  });

  it('acquires only the exact mesh-planned account and releases without health impact', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator(accounts);
    const acquisition = await coordinator.acquire({
      accountId: 'codex-a', targetProviderId: 'openai', transportProviderId: 'codex',
      modelId: 'gpt-5.5', requestId: 'planned-attempt',
    });

    expect(acquisition.lease.accountId).toBe('codex-a');
    await acquisition.release?.();
    await acquisition.release?.();
    await expect(coordinator.acquire({
      accountId: 'codex-a', targetProviderId: 'openai', transportProviderId: 'codex',
      modelId: 'gpt-5.5', requestId: 'next-attempt',
    })).resolves.toMatchObject({ lease: { accountId: 'codex-a' } });
  });

  it('marks auth-failed accounts as unavailable for later acquisitions', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);
    const first = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:a',
    });

    await first.recordOutcome({ status: 'auth_failed' });

    await expect(
      coordinator.acquire({
        targetProviderId: 'openai',
        transportProviderId: 'codex',
        modelId: 'gpt-5.5',
        workspaceId: 'ws_1',
        affinityKey: 'chat_session:b',
      }),
    ).rejects.toBeInstanceOf(AccountTransportAcquireError);
  });

  it('auto-recovers a rate-limited account after cooldown expires', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);

    const first = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:a',
      requestId: 'req_1',
      now: '2026-06-16T12:00:00.000Z',
    });

    // Record rate_limited with a 5-second cooldown
    await first.recordOutcome({
      status: 'rate_limited',
      retryAfterMs: 5000,
      finishedAt: '2026-06-16T12:00:00.000Z',
    });

    // During cooldown: no eligible account
    await expect(
      coordinator.acquire({
        targetProviderId: 'openai',
        transportProviderId: 'codex',
        modelId: 'gpt-5.5',
        workspaceId: 'ws_1',
        affinityKey: 'chat_session:b',
        requestId: 'req_2',
        now: '2026-06-16T12:00:03.000Z', // 3s later, still in cooldown
      }),
    ).rejects.toBeInstanceOf(AccountTransportAcquireError);

    // After cooldown: account recovers
    const recovered = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:c',
      requestId: 'req_3',
      now: '2026-06-16T12:00:06.000Z', // 6s later, cooldown expired
    });

    expect(recovered.lease.accountId).toBe('codex-a');
  });

  it('exposes lifecycle recovery to inventory readers without an acquisition', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);
    const first = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex',
      now: '2026-06-16T12:00:00.000Z',
    });
    await first.recordOutcome({
      status: 'rate_limited', retryAfterMs: 5_000,
      finishedAt: '2026-06-16T12:00:00.000Z',
    });

    expect(coordinator.refreshLifecycle('2026-06-16T12:00:03.000Z')).toEqual([]);
    expect(coordinator.refreshLifecycle('2026-06-16T12:00:06.000Z')).toEqual(['codex-a']);
    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex',
      now: '2026-06-16T12:00:06.000Z',
    })).resolves.toMatchObject({ lease: { accountId: 'codex-a' } });
  });

  it('rotates to next account when one is rate-limited', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator(accounts);

    const first = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:a',
      requestId: 'req_1',
      now: '2026-06-16T12:00:00.000Z',
    });

    await first.recordOutcome({
      status: 'rate_limited',
      retryAfterMs: 60000,
      finishedAt: '2026-06-16T12:00:00.000Z',
    });

    // Next acquire should get a different account (rotation)
    const second = await coordinator.acquire({
      targetProviderId: 'openai',
      transportProviderId: 'codex',
      modelId: 'gpt-5.5',
      workspaceId: 'ws_1',
      affinityKey: 'chat_session:b',
      requestId: 'req_2',
      now: '2026-06-16T12:00:01.000Z',
    });

    expect(second.lease.accountId).not.toBe(first.lease.accountId);
  });

  it('never lets a concurrent rate limit flip a reauth-required credential back to cooldown', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });

    await leaseA.recordOutcome({
      status: 'auth_failed', finishedAt: '2026-06-16T12:00:00.000Z',
    });
    // A sibling lease already in flight answers rate_limited 20ms later.
    await leaseB.recordOutcome({
      status: 'rate_limited', retryAfterMs: 60_000, finishedAt: '2026-06-16T12:00:00.020Z',
    });

    // The broken credential stays out of rotation past any cooldown window.
    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-c', now: '2026-06-16T12:30:00.000Z',
    })).rejects.toBeInstanceOf(AccountTransportAcquireError);
  });

  it('never truncates an active rate-limit cooldown when a sibling lease records a shorter delay', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });

    await leaseA.recordOutcome({
      status: 'rate_limited', retryAfterMs: 300_000, finishedAt: '2026-06-16T12:00:00.000Z',
    });
    await leaseB.recordOutcome({
      status: 'rate_limited', retryAfterMs: 5_000, finishedAt: '2026-06-16T12:00:00.020Z',
    });

    // Still throttled at the sibling's short horizon: the 300s window stands.
    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-c', now: '2026-06-16T12:00:10.000Z',
    })).rejects.toBeInstanceOf(AccountTransportAcquireError);
    // Probe just inside the retained horizon: a clamp to the 60s default
    // cooldown would wrongly release the seat here.
    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-c2', now: '2026-06-16T12:04:59.000Z',
    })).rejects.toBeInstanceOf(AccountTransportAcquireError);
    // And the seat recovers at the retained 300s boundary.
    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-d', now: '2026-06-16T12:05:01.000Z',
    })).resolves.toMatchObject({ lease: { accountId: 'codex-a' } });
  });

  it('extends an active rate-limit cooldown when a sibling lease records a longer delay', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });

    await leaseA.recordOutcome({
      status: 'rate_limited', retryAfterMs: 5_000, finishedAt: '2026-06-16T12:00:00.000Z',
    });
    await leaseB.recordOutcome({
      status: 'rate_limited', retryAfterMs: 300_000, finishedAt: '2026-06-16T12:00:00.020Z',
    });

    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-c', now: '2026-06-16T12:00:10.000Z',
    })).rejects.toBeInstanceOf(AccountTransportAcquireError);
    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-d', now: '2026-06-16T12:05:01.000Z',
    })).resolves.toMatchObject({ lease: { accountId: 'codex-a' } });
  });

  it('tracks a short sibling rate limit inside a longer non-quota cooldown without hijacking it', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator();
    const stored = coordinator.addAccount({ ...accounts[0] });
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });
    // A restored non-quota cooldown (600s, no rate-limit note) is already
    // in effect when the sibling lease is refused for quota.
    stored.status = 'cooldown';
    stored.cooldownUntil = '2026-06-16T12:10:00.000Z';

    await leaseB.recordOutcome({
      status: 'rate_limited', retryAfterMs: 2_000, finishedAt: '2026-06-16T12:00:01.000Z',
    });

    // The overall cooldown keeps its 600s horizon; the quota window and
    // the explicit delay end with the sibling's 2s ask, so the diagnostic
    // stops claiming rate-limited long before the cooldown itself ends.
    expect(stored.cooldownUntil).toBe('2026-06-16T12:10:00.000Z');
    expect(stored.rateLimitUntil).toBe('2026-06-16T12:00:03.000Z');
    expect(stored.explicitRetryUntil).toBe('2026-06-16T12:00:03.000Z');
    expect(stored.lastRateLimitRetryAfterMs).toBe(2_000);
    void leaseA;
  });

  it('keeps the explicit provider delay when a late headerless sibling extends the rate window', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator();
    const stored = coordinator.addAccount({ ...accounts[0] });
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });

    await leaseA.recordOutcome({
      status: 'rate_limited', retryAfterMs: 120_000, finishedAt: '2026-06-16T12:00:00.000Z',
    });
    // 65s later a headerless sibling refusal extends the window by the
    // 60s default (to +125s) but carries no provider delay of its own.
    await leaseB.recordOutcome({
      status: 'rate_limited', finishedAt: '2026-06-16T12:01:05.000Z',
    });

    expect(stored.cooldownUntil).toBe('2026-06-16T12:02:05.000Z');
    expect(stored.rateLimitUntil).toBe('2026-06-16T12:02:05.000Z');
    // The explicit 120s ask still governs Retry-After until +120s.
    expect(stored.explicitRetryUntil).toBe('2026-06-16T12:02:00.000Z');
  });

  it('clears the rate-limit note on an external-custody auth failure during a rate window', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator();
    const stored = coordinator.addAccount({
      ...accounts[0],
      metadata: {
        seatExternalAuthority: {
          seatRef: 'seat-1', ownerScope: 'owner-a', epoch: 1, generation: 1, operationId: 'op-1',
        },
      },
    });
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });

    await leaseA.recordOutcome({
      status: 'rate_limited', retryAfterMs: 60_000, finishedAt: '2026-06-16T12:00:00.000Z',
    });
    await leaseB.recordOutcome({
      status: 'auth_failed', finishedAt: '2026-06-16T12:00:01.000Z',
    });

    expect(stored.status).toBe('cooldown');
    expect(stored.lastRateLimitRetryAfterMs).toBeUndefined();
    expect(stored.rateLimitUntil).toBeUndefined();
    expect(stored.explicitRetryUntil).toBeUndefined();
  });

  it('never resurrects a reauth-required seat when a sibling lease completes after auth_failed', async () => {
    const coordinator = new InMemoryAccountTransportCoordinator([accounts[0]]);
    const leaseA = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-a', now: '2026-06-16T12:00:00.000Z',
    });
    const leaseB = await coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-b', now: '2026-06-16T12:00:00.000Z',
    });

    await leaseA.recordOutcome({
      status: 'auth_failed', finishedAt: '2026-06-16T12:00:00.000Z',
    });
    await leaseB.recordOutcome({
      status: 'success', finishedAt: '2026-06-16T12:00:01.000Z',
    });

    await expect(coordinator.acquire({
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-5.5',
      requestId: 'req-c', now: '2026-06-16T12:30:00.000Z',
    })).rejects.toBeInstanceOf(AccountTransportAcquireError);
  });
});
