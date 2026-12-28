import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeEnrollmentProvider, claudeDirectProfile } from '../../src/enrollment/claude-code.js';
import { MistralVibeEnrollmentProvider } from '../../src/enrollment/mistral-vibe.js';
import { InMemoryKeyring } from '../../src/node/keyring/in-memory-keyring.js';
import { LocalAccountTransportService } from '../../src/service/local-account-transport-service.js';

const ownerScope = 'tenant:direct';
const start = { configRef: 'claude-code', mode: 'cli', redirectUri: '', ownerScope } as const;
const profile = claudeDirectProfile('test-registered-app');
const grant = (n: number) => Response.json({
  access_token: 'access-' + n, refresh_token: 'refresh-' + n, expires_in: 60, scope: 'user:inference',
});

async function setup() {
  vi.useFakeTimers({ toFake: ['Date'] });
  const keyring = new InMemoryKeyring();
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(grant(0));
  const configResolver = { resolveConfig: async () => profile };
  const create = () => new LocalAccountTransportService(keyring, new Map([
    ['claude-code', new ClaudeCodeEnrollmentProvider({ configResolver, fetchFn })],
  ]), configResolver);
  const service = create();
  const session = await service.enroll('claude-code', start);
  if (session.kind !== 'authorization-url') throw Error('Expected browser consent');
  const code = 'test#' + new URL(session.url).searchParams.get('state');
  const { accountId } = await service.completeClaudeEnrollment(session.enrollmentId, code, ownerScope);
  const input = { accountId, ownerScopeRef: ownerScope, transportProviderId: 'claude-code',
    targetProviderId: 'anthropic', affinityKey: 'session' };
  const acquire = (instance = service) => instance.acquireDirect(input, profile.id);
  const expire = () => vi.setSystemTime(Date.now() + 61_000);
  return { service, create, acquire, expire, keyring, fetchFn, accountId, prefix: 'sentropic-llm-mesh:' + accountId };
}

afterEach(() => { vi.useRealTimers(); });

describe('direct account state', () => {
  it('keeps the live lease, reservation and outcome recorder when another instance rotates', async () => {
    const { service, create, acquire, expire, fetchFn } = await setup();
    const first = await acquire();
    expire();
    fetchFn.mockResolvedValueOnce(grant(1));
    const other = create();
    await other.release(await acquire(other));
    const next = await acquire();
    expect(next.material.accessToken).toBe('access-1');
    expect(next.lease.leaseId).toBe(first.lease.leaseId);
    expect(service['coordinator']['reservations'].has(first.reservation.reservationId)).toBe(true);
    await service.release(next);
    await first.recordOutcome({ status: 'rate_limited', retryAfterMs: 5000 });
    await expect(acquire()).rejects.toMatchObject({ code: 'no_active_account' });
    expect(service['coordinator']['reservations'].size).toBe(0);
  });

  it('records a refusal of the current token even when its public record is being reloaded', async () => {
    const { service, acquire, keyring, fetchFn, prefix } = await setup();
    const first = await acquire();
    const record = JSON.parse((await keyring.getSecret(prefix + ':public'))!);
    record.updatedAt = new Date(Date.now() + 1).toISOString();
    await keyring.setSecret(prefix + ':public', JSON.stringify(record));
    const loading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = keyring.getSecret.bind(keyring);
    keyring.getSecret = async key => {
      if (key === prefix + ':envelope') {
        keyring.getSecret = read;
        loading.resolve();
        await resume.promise;
      }
      return read(key);
    };
    const pending = acquire();
    await loading.promise;
    const refused = service.recordDirectAuthFailure(first);
    resume.resolve();
    await service.release(await pending);
    await refused;
    await service.release(first);
    fetchFn.mockResolvedValueOnce(grant(1));
    const next = await acquire();
    expect(next.material.accessToken).toBe('access-1');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await service.release(next);
  });

  it.each(['cold', 'stale'])('never replays a consumed grant when two %s loads overlap renewal', async cache => {
    const { service, create, acquire, expire, fetchFn, keyring, prefix, accountId } = await setup();
    const local = cache === 'cold' ? create() : service;
    if (cache === 'stale') {
      expire();
      fetchFn.mockResolvedValueOnce(grant(1));
      const other = create();
      await other.release(await acquire(other));
    }
    expire();
    fetchFn.mockClear();
    const started = Promise.withResolvers<void>();
    const renewal = Promise.withResolvers<Response>();
    fetchFn.mockImplementationOnce(() => { started.resolve(); return renewal.promise; })
      .mockImplementation(async () => grant(3));
    // Hold a competing restore's old snapshot until the first request has spent its grant.
    const read = keyring.getSecret.bind(keyring);
    let snapshots = 0;
    keyring.getSecret = async key => {
      const raw = await read(key);
      if (key === prefix + ':envelope' && !local['accountsMap'].has(accountId) && ++snapshots === 2) {
        await started.promise;
      }
      return raw;
    };
    const pending = Promise.all([acquire(local), acquire(local)]);
    await started.promise;
    renewal.resolve(grant(2));
    const leases = [...await pending, await acquire(local)];
    expect(fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).refresh_token))
      .toEqual([cache === 'cold' ? 'refresh-0' : 'refresh-1']);
    expect(leases.map(lease => lease.material.accessToken)).toEqual(['access-2', 'access-2', 'access-2']);
    expect(JSON.parse((await read(prefix + ':envelope'))!).refreshToken).toBe('refresh-2');
    for (const lease of leases) await local.release(lease);
  });

  it('does not spend a grant rotated by a peer with identical public metadata', async () => {
    const { service, create, acquire, keyring, fetchFn, prefix } = await setup();
    const refuse = async (instance: LocalAccountTransportService) => {
      const lease = await acquire(instance);
      await instance.recordDirectAuthFailure(lease);
      await instance.release(lease);
    };
    // Both processes receive a 401 and renew in the same clock tick.
    fetchFn.mockResolvedValueOnce(grant(1)).mockResolvedValueOnce(grant(2)).mockResolvedValueOnce(grant(3));
    await refuse(service);
    await service.release(await acquire());
    const before = await keyring.getSecret(prefix + ':public');
    const peer = create();
    await refuse(peer);
    await refuse(service);
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const commit = keyring.compareAndSetSecrets.bind(keyring);
    keyring.compareAndSetSecrets = async (updates, guards) => {
      keyring.compareAndSetSecrets = commit;
      ready.resolve();
      await resume.promise;
      return commit(updates, guards);
    };
    const pending = acquire();
    await ready.promise;
    await peer.release(await acquire(peer));
    expect(await keyring.getSecret(prefix + ':public')).toBe(before);
    resume.resolve();
    const [result] = await Promise.allSettled([pending]);
    expect(fetchFn.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)).refresh_token))
      .toEqual(['refresh-0', 'refresh-1']);
    expect(result.status).toBe('rejected');
    const next = await acquire();
    expect(next.material.accessToken).toBe('access-2');
    await service.release(next);
  });

  it.each(['reauth_required', 'other owner', 'removed', 'external'])(
    'refuses a foreign %s record while the local renewal finishes', async change => {
      const { service, acquire, expire, keyring, fetchFn, accountId, prefix } = await setup();
      expire();
      fetchFn.mockResolvedValueOnce(grant(1));
      const published = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const read = keyring.getSecret.bind(keyring);
      const commit = keyring.compareAndSetSecrets.bind(keyring);
      keyring.compareAndSetSecrets = async (updates, guards) => {
        const ok = await commit(updates, guards);
        if (ok && updates.some(update => update.key === prefix + ':envelope')) {
          // Pause the first removal check after publication, before the service returns the new token.
          keyring.getSecret = async key => {
            if (key === prefix + ':removed') {
              keyring.getSecret = read;
              published.resolve();
              await finish.promise;
            }
            return read(key);
          };
        }
        return ok;
      };
      const first = acquire();
      await published.promise;
      const record = JSON.parse((await read(prefix + ':public'))!);
      if (change === 'other owner') {
        await keyring.setSecret(prefix + ':owner', JSON.stringify({ v: 1, accountId, ownerScopeRef: 'other' }));
      } else if (change === 'removed') {
        await keyring.setSecret(prefix + ':removed', JSON.stringify({ v: 1, accountId, ownerScopeRef: ownerScope,
          removedAt: new Date().toISOString() }));
      } else {
        if (change === 'external') record.account.metadata.seatExternalAuthority = { seatRef: 'external' };
        else record.status = record.account.status = 'reauth_required';
        await keyring.setSecret(prefix + ':public', JSON.stringify(record));
      }
      const pending = Promise.allSettled([first, acquire()]);
      finish.resolve();
      const results = await pending;
      expect(results[1].status).toBe('rejected');
      expect(results[0].status).toBe('rejected');
      expect(service['coordinator']['reservations'].size).toBe(0);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

  it('forgets the polling provider after a rejected enrollment without an explicit cancel', async () => {
    const provider = new MistralVibeEnrollmentProvider({ fetchFn: vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ process_id: 'test', sign_in_url: 'https://console.mistral.ai/consent',
        poll_url: 'https://console.mistral.ai/poll' }))
      .mockResolvedValueOnce(Response.json({ status: 'denied' })) });
    const service = new LocalAccountTransportService(new InMemoryKeyring(),
      new Map([['mistral-vibe', provider]]), { resolveConfig: async () => ({}) });
    const { enrollmentId } = await service.enroll('mistral-vibe', { ...start, configRef: 'mistral-vibe' });
    await expect(service.pollForCompletion(enrollmentId)).rejects.toThrow(/denied/);
    expect(service['enrollmentProviders'].has(enrollmentId)).toBe(false);
  });
});
