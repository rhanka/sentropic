import { describe, expect, it, vi } from 'vitest';
import { LocalAccountTransportService } from '../../src/service/local-account-transport-service.js';
import { InMemoryKeyring } from '../../src/node/keyring/in-memory-keyring.js';
import type { EnrollmentProvider } from '../../src/enrollment/contracts.js';
import { accountRecoveryKindOf } from '../../src/route-account-failure.js';
import { AccountTransportAcquireError } from '../../src/account-transports.js';

const subject = { principalRef: 'session-a', ownerScopeRef: 'owner-a' };
const runtime = {
  async generate() { throw new Error('unused'); },
  async stream() { return { async *[Symbol.asyncIterator]() {} }; },
};

const museAccount = (accountId: string, priority?: number) => ({
  accountId,
  ownerScopeRef: 'owner-a',
  targetProviderId: 'muse',
  transportProviderId: 'muse-code',
  accessToken: `token-${accountId}`,
  status: 'active' as const,
  modelIds: ['muse-spark-1.3'],
  enrollmentCompletedAt: '2026-08-01T00:00:00Z',
  ...(priority !== undefined ? { priority } : {}),
});

describe('multi-account priority propagation', () => {
  it('exposes persisted priority on eligible descriptors (T07)', async () => {
    const service = new LocalAccountTransportService(
      new InMemoryKeyring(), new Map(), { async resolveConfig() { return {}; } },
    );
    service.registerAccount(museAccount('acct_primary', 100));
    service.registerAccount(museAccount('acct_secondary', 50));
    service.registerAccount(museAccount('acct_unprioritized'));

    const eligible = await service.createRouteDirectory(runtime).listEligible(subject);
    expect(eligible.find((a) => a.accountRef === 'acct_primary')?.priority).toBe(100);
    expect(eligible.find((a) => a.accountRef === 'acct_secondary')?.priority).toBe(50);
    // The coordinator normalizes an absent priority to 0 (design §3.1).
    expect(eligible.find((a) => a.accountRef === 'acct_unprioritized')?.priority ?? 0).toBe(0);
  });

  it('excludes accounts of another owner scope (T12)', async () => {
    const service = new LocalAccountTransportService(
      new InMemoryKeyring(), new Map(), { async resolveConfig() { return {}; } },
    );
    service.registerAccount(museAccount('acct_mine', 100));
    service.registerAccount({ ...museAccount('acct_theirs', 200), ownerScopeRef: 'owner-b' });

    const eligible = await service.createRouteDirectory(runtime).listEligible(subject);
    expect(eligible.map((a) => a.accountRef)).toEqual(['acct_mine']);
  });

  it('refuses a pinned acquire across owner scopes by typed code (T12 scope)', async () => {
    const service = new LocalAccountTransportService(
      new InMemoryKeyring(), new Map(), { async resolveConfig() { return {}; } },
    );
    service.registerAccount({ ...museAccount('acct_theirs', 100), ownerScopeRef: 'owner-b' });

    const error = await service.acquire({
      accountId: 'acct_theirs', ownerScopeRef: 'owner-a',
      targetProviderId: 'muse', transportProviderId: 'muse-code',
      modelId: 'muse-spark-1.3',
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(AccountTransportAcquireError);
    expect((error as AccountTransportAcquireError).code).toBe('scope-mismatch');
  });

  it('refuses a pinned acquire that omits the owner scope of a scoped account (T12 omitted)', async () => {
    const service = new LocalAccountTransportService(
      new InMemoryKeyring(), new Map(), { async resolveConfig() { return {}; } },
    );
    service.registerAccount(museAccount('acct_scoped', 100));

    const error = await service.acquire({
      accountId: 'acct_scoped',
      targetProviderId: 'muse', transportProviderId: 'muse-code',
      modelId: 'muse-spark-1.3',
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(AccountTransportAcquireError);
    expect((error as AccountTransportAcquireError).code).toBe('scope-mismatch');
  });

  it('refuses a pinned acquire that omits the owner scope against a legacy unscoped account (T12 omitted legacy)', async () => {
    const service = new LocalAccountTransportService(
      new InMemoryKeyring(), new Map(), { async resolveConfig() { return {}; } },
    );
    // Registered before owner scopes existed: no ownerScopeRef at all. Two
    // absent scopes must not count as a match for a pinned acquire.
    const { ownerScopeRef: _dropped, ...legacy } = museAccount('acct_legacy', 100);
    service.registerAccount(legacy as never);

    const error = await service.acquire({
      accountId: 'acct_legacy',
      targetProviderId: 'muse', transportProviderId: 'muse-code',
      modelId: 'muse-spark-1.3',
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(AccountTransportAcquireError);
    expect((error as AccountTransportAcquireError).code).toBe('scope-mismatch');
  });

  it('retains priority across a token refresh and a restore (T07, T08)', async () => {
    const keyring = new InMemoryKeyring();
    const refresh = vi.fn(async (input: { accountId: string }) => ({
      accountId: input.accountId, accessToken: 'fresh-access',
      refreshToken: 'rotated-refresh', expiresAt: '2099-01-01T00:00:00.000Z',
      authClientConfigVersion: 'v1.0.0',
    }));
    const providers = new Map<string, EnrollmentProvider>([
      ['codex', { refresh } as unknown as EnrollmentProvider],
    ]);
    const config = { async resolveConfig() { return {}; } };
    const service = new LocalAccountTransportService(keyring, providers, config);
    service.registerAccount({
      accountId: 'refreshable-priority', ownerScopeRef: 'owner-a',
      targetProviderId: 'openai', transportProviderId: 'codex',
      accessToken: 'stale-access', refreshToken: 'valid-refresh', status: 'active',
      modelIds: ['gpt-6.1-sol'], expiresAt: '2000-01-01T00:00:00.000Z',
      enrollmentCompletedAt: '1999-12-31T00:00:00Z', priority: 42,
    });

    await service.acquire({
      accountId: 'refreshable-priority', ownerScopeRef: 'owner-a',
      targetProviderId: 'openai', transportProviderId: 'codex', modelId: 'gpt-6.1-sol',
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    const restored = new LocalAccountTransportService(keyring, providers, config);
    const eligible = await restored.createRouteDirectory(runtime).listEligible(subject);
    expect(eligible.find((a) => a.accountRef === 'refreshable-priority')?.priority).toBe(42);
  });

  it('preserves distinct accounts across restore and removal (T46)', async () => {
    const keyring = new InMemoryKeyring();
    const refresh = vi.fn(async (input: { accountId: string }) => ({
      accountId: input.accountId, accessToken: 'fresh-access',
      refreshToken: 'rotated-grant', expiresAt: '2099-01-01T00:00:00.000Z',
      authClientConfigVersion: 'v1.0.0',
    }));
    const providers = new Map<string, EnrollmentProvider>([
      ['muse-code', { refresh } as unknown as EnrollmentProvider],
    ]);
    const config = { async resolveConfig() { return {}; } };
    const service = new LocalAccountTransportService(keyring, providers, config);
    const deviceAccount = (accountId: string, priority: number) => ({
      ...museAccount(accountId, priority),
      refreshToken: 'grant-1', expiresAt: '2000-01-01T00:00:00.000Z',
      metadata: { auth_type: 'device-flow' },
    });
    service.registerAccount(deviceAccount('acct_primary', 100));
    service.registerAccount(deviceAccount('acct_secondary', 50));
    const target = {
      requestedModel: 'muse-spark-1.3', providerId: 'muse', modelId: 'muse-spark-1.3',
      transportProviderId: 'muse-code', reason: 'exact' as const,
    };
    const directory = service.createRouteDirectory(runtime);
    // Recovery refreshes persist both public records to the keyring.
    await directory.recoverSameAccountAttempt!({
      subject, accountRef: 'acct_primary', target, requestId: 'r1', attemptIndex: 0,
    });
    await directory.recoverSameAccountAttempt!({
      subject, accountRef: 'acct_secondary', target, requestId: 'r2', attemptIndex: 0,
    });

    const restored = new LocalAccountTransportService(keyring, providers, config);
    const eligible = await restored.createRouteDirectory(runtime).listEligible(subject);
    expect(eligible.map((a) => [a.accountRef, a.priority])).toEqual([
      ['acct_primary', 100], ['acct_secondary', 50],
    ]);

    await service.removeAccount('acct_primary', 'owner-a');
    const afterRemoval = new LocalAccountTransportService(keyring, providers, config);
    const remaining = await afterRemoval.createRouteDirectory(runtime).listEligible(subject);
    expect(remaining.map((a) => a.accountRef)).toEqual(['acct_secondary']);
    const error = await afterRemoval.createRouteDirectory(runtime)
      .recoverSameAccountAttempt!({
        subject, accountRef: 'acct_primary', target, requestId: 'r3', attemptIndex: 0,
      }).catch((cause: unknown) => cause);
    expect(accountRecoveryKindOf(error)).toBe('removed');
  });
});
