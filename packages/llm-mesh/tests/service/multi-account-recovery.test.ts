import { describe, expect, it, vi } from 'vitest';
import { LocalAccountTransportService } from '../../src/service/local-account-transport-service.js';
import { InMemoryKeyring } from '../../src/node/keyring/in-memory-keyring.js';
import type { EnrollmentProvider } from '../../src/enrollment/contracts.js';
import { accountRecoveryKindOf } from '../../src/route-account-failure.js';

const subject = { principalRef: 'session-a', ownerScopeRef: 'owner-a' };
const target = {
  requestedModel: 'muse-spark-1.3', providerId: 'muse', modelId: 'muse-spark-1.3',
  transportProviderId: 'muse-code', reason: 'exact' as const,
};
const refreshed = (accountId: string) => ({
  accountId, accessToken: 'fresh-access', refreshToken: 'rotated-grant',
  expiresAt: '2099-01-01T00:00:00.000Z', authClientConfigVersion: 'v1.0.0',
});

const setup = (refreshImpl: (input: { accountId: string }) => Promise<unknown>) => {
  const keyring = new InMemoryKeyring();
  const refresh = vi.fn(refreshImpl);
  const providers = new Map<string, EnrollmentProvider>([
    ['muse-code', { refresh } as unknown as EnrollmentProvider],
  ]);
  const service = new LocalAccountTransportService(
    keyring, providers, { async resolveConfig() { return {}; } },
  );
  const seenTokens: string[] = [];
  const directory = service.createRouteDirectory({
    generate: async (request) => {
      const auth = request.auth as { material: { accessToken: string } };
      seenTokens.push(auth.material.accessToken);
      return {
        id: 'r1', providerId: 'muse' as const, modelId: 'muse-spark-1.3' as never,
        message: { role: 'assistant' as const, content: 'ok' }, text: 'ok',
        toolCalls: [], finishReason: 'stop' as const,
      };
    },
    async stream() { return { async *[Symbol.asyncIterator]() {} }; },
  });
  const register = (metadata: Record<string, unknown>) => service.registerAccount({
    accountId: 'acct_muse_primary', ownerScopeRef: 'owner-a',
    targetProviderId: 'muse', transportProviderId: 'muse-code',
    accessToken: 'stale-access', refreshToken: 'grant-1', status: 'active',
    modelIds: ['muse-spark-1.3'], expiresAt: '2000-01-01T00:00:00.000Z',
    enrollmentCompletedAt: '2026-08-01T00:00:00Z', metadata,
  });
  return { keyring, refresh, service, directory, seenTokens, register };
};

const recover = (directory: ReturnType<typeof setup>['directory'], requestId = 'req-1') =>
  directory.recoverSameAccountAttempt!({
    subject, accountRef: 'acct_muse_primary', target, requestId, attemptIndex: 0,
  });

describe('same-account recovery port', () => {
  it('refreshes the device-flow grant and returns a fresh pinned attempt', async () => {
    const { directory, refresh, seenTokens, register } = setup(
      async (input) => refreshed(input.accountId),
    );
    register({ auth_type: 'device-flow' });

    const attempt = await recover(directory);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(attempt.accountRef).toBe('acct_muse_primary');
    expect(attempt.authRefreshConsumed).toBe(true);
    await attempt.generate({ messages: [{ role: 'user', content: 'hi' }] });
    expect(seenTokens).toEqual(['fresh-access']);
  });

  it('maps a definitive refresh failure without serving (T24 service side)', async () => {
    const { directory, register } = setup(async () => { throw new Error('invalid_grant'); });
    register({ auth_type: 'device-flow' });

    const error = await recover(directory).catch((cause: unknown) => cause);
    expect(accountRecoveryKindOf(error)).toBe('definitive');
    const eligible = await directory.listEligible(subject);
    expect(eligible[0]?.readiness).toBe('reauth-required');
  });

  it('maps a transient refresh failure and keeps the account active (T25 service side)', async () => {
    const { directory, register } = setup(
      async () => { throw new Error('token endpoint (429)'); },
    );
    register({ auth_type: 'device-flow' });

    const error = await recover(directory).catch((cause: unknown) => cause);
    expect(accountRecoveryKindOf(error)).toBe('transient');
    const eligible = await directory.listEligible(subject);
    expect(eligible[0]?.readiness).toBe('ready');
  });

  it('refuses CLI-imported Muse seats without calling the provider (T45)', async () => {
    const { directory, refresh, register } = setup(
      async (input) => refreshed(input.accountId),
    );
    register({});

    const error = await recover(directory).catch((cause: unknown) => cause);
    expect(accountRecoveryKindOf(error)).toBe('unsupported');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('never resurrects an account removed during refresh (T30)', async () => {
    const keyringHolder: { keyring?: InMemoryKeyring } = {};
    const { directory, refresh, register, keyring } = setup(async (input) => {
      keyringHolder.keyring = keyring;
      await keyring.setSecret(
        'sentropic-llm-mesh:acct_muse_primary:removed',
        JSON.stringify({
          v: 1, accountId: 'acct_muse_primary', ownerScopeRef: 'owner-a',
          removedAt: '2026-08-10T00:00:00Z',
        }),
      );
      return refreshed(input.accountId);
    });
    register({ auth_type: 'device-flow' });

    const error = await recover(directory).catch((cause: unknown) => cause);
    expect(accountRecoveryKindOf(error)).toBe('removed');
    const again = await recover(directory, 'req-2').catch((cause: unknown) => cause);
    expect(accountRecoveryKindOf(again)).toBe('removed');
    expect(refresh).toHaveBeenCalledTimes(1);
    void keyringHolder;
  });

  it('attests the credential reacquisition actually acquired after its own refresh (T31 revision)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T00:00:00.000Z'));
    try {
      let calls = 0;
      const { directory, refresh, register, keyring, seenTokens } = setup(async (input) => {
        calls += 1;
        return calls === 1
          ? {
            ...refreshed(input.accountId), accessToken: 'first-refresh',
            expiresAt: '2026-08-10T00:01:00.000Z',
          }
          : { ...refreshed(input.accountId), accessToken: 'second-refresh' };
      });
      // Once the recovery refresh lands, time passes its short expiry, so
      // reacquisition legitimately refreshes again. The attested revision
      // is the post-acquire snapshot (the credential actually acquired),
      // so the replay serves on it instead of being dropped as superseded.
      const originalGet = keyring.getSecret.bind(keyring);
      let jumped = false;
      keyring.getSecret = async (key: string) => {
        const value = await originalGet(key);
        if (!jumped && calls === 1 && key.endsWith(':removed')) {
          jumped = true;
          vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
        }
        return value;
      };
      register({ auth_type: 'device-flow' });

      const attempt = await recover(directory);
      expect(refresh).toHaveBeenCalledTimes(2);
      const eligible = await directory.listEligible(subject);
      expect(attempt.revision).toBe(eligible[0]?.revision);
      await attempt.generate({ messages: [{ role: 'user', content: 'hi' }] });
      expect(seenTokens).toEqual(['second-refresh']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one in-flight refresh between concurrent recoveries (T31)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { directory, refresh, register } = setup(async (input) => {
      await gate;
      return refreshed(input.accountId);
    });
    register({ auth_type: 'device-flow' });

    const first = recover(directory, 'req-1');
    const second = recover(directory, 'req-2');
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    release();
    const attempts = await Promise.all([first, second]);
    expect(attempts.map((a) => a.accountRef)).toEqual([
      'acct_muse_primary', 'acct_muse_primary',
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
