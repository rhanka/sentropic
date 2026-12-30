import { describe, expect, it } from 'vitest';
import type { AdmissionResult } from '../src/security/contract.js';
import { createSecurity } from '../src/security/security.js';
import { resolveSecuritySettings } from '../src/security/settings.js';
import { HOUR, memoryWorld, MINUTE, onEachStore, securityOn } from './fixtures/security-stores.js';

const times = async (count: number, act: () => Promise<AdmissionResult>): Promise<number> =>
  (await Promise.all(Array.from({ length: count }, act))).filter((entry) => entry.ok).length;

onEachStore('security limits', (open) => {
  it('makes the 11th use in a minute wait, and counts each account and action apart', async () => {
    const world = open();
    const security = securityOn(world);
    expect(await times(10, () => security.admit('publish', 'alice'))).toBe(10);
    const result = await security.admit('publish', 'alice');
    if (result.ok) throw new Error('expected an admission refusal');
    const { refusal } = result;
    expect(refusal).toMatchObject({ code: 'rate_limited', reasons: [], limit: { action: 'publish', uses: 10, per: 'minute' } });
    expect(refusal!.retryAfterSeconds).toBeGreaterThan(50);
    expect(refusal!.retryAfterSeconds).toBeLessThanOrEqual(61);
    expect(await security.admit('publish', 'bob')).toMatchObject({ ok: true });
    expect(await security.admit('open', 'alice')).toMatchObject({ ok: true });
    expect(await securityOn(world, undefined, 'other').admit('publish', 'alice')).toMatchObject({ ok: true });
    await world.wait(MINUTE);
    expect(await security.admit('publish', 'alice')).toMatchObject({ ok: true });
  });

  it('does not count a refused use and reports the full day limit', async () => {
    const world = open();
    const security = securityOn(world, { limits: { open: { perMinute: 2, perDay: 3 } } });
    expect(await times(50, () => security.admit('open', 'alice'))).toBe(2);
    await world.wait(MINUTE);
    expect(await security.admit('open', 'alice')).toMatchObject({ ok: true });
    const result = await security.admit('open', 'alice');
    if (result.ok) throw new Error('expected an admission refusal');
    const { refusal } = result;
    expect(refusal?.limit).toEqual({ action: 'open', uses: 3, per: 'day' });
    expect(refusal!.retryAfterSeconds).toBeGreaterThan(23 * 3600);
    await world.wait(24 * HOUR);
    expect(await times(3, () => security.admit('open', 'alice'))).toBe(2);
  });

  it('reports the minute when both limits are full and the minute ends later', async () => {
    const world = open();
    const security = securityOn(world, { limits: { open: { perMinute: 2, perDay: 3 } } });
    await security.admit('open', 'alice');
    await world.wait(24 * HOUR - 30_000);
    expect(await times(2, () => security.admit('open', 'alice'))).toBe(2);
    const result = await security.admit('open', 'alice');
    if (result.ok) throw new Error('expected an admission refusal');
    const { refusal } = result;
    expect(refusal?.limit).toEqual({ action: 'open', uses: 2, per: 'minute' });
    expect(refusal!.retryAfterSeconds).toBeGreaterThan(50);
  });

  it('allows a burst up to the hourly quota and starts a new window after an hour', async () => {
    const world = open();
    const security = securityOn(world);
    expect(await times(10, () => security.admit('lookup', 'alice'))).toBe(3);
    await world.wait(MINUTE);
    expect(await security.admit('lookup', 'alice')).toMatchObject({
      ok: false, refusal: { retryAfterSeconds: 59 * 60, limit: { action: 'lookup', uses: 3, per: 'hour' } },
    });
    await world.wait(59 * MINUTE);
    expect(await times(4, () => security.admit('lookup', 'alice'))).toBe(3);
  });

  it('reports the hourly limit when it ends after the full daily limit', async () => {
    const world = open();
    const security = securityOn(world, { limits: { lookup: { perHour: 2, perDay: 3 } } });
    await security.admit('lookup', 'alice');
    await world.wait(24 * HOUR - 20 * MINUTE);
    expect(await times(2, () => security.admit('lookup', 'alice'))).toBe(2);
    expect(await security.admit('lookup', 'alice')).toMatchObject({
      ok: false, refusal: { retryAfterSeconds: 3600, limit: { action: 'lookup', uses: 2, per: 'hour' } },
    });
  });
});

describe('security limits', () => {
  it('issues distinct permits with the store time, even for simultaneous uses', async () => {
    const security = securityOn(memoryWorld());
    const [first, second] = await Promise.all([security.admit('open', 'alice'), security.admit('open', 'alice')]);
    if (!first.ok || !second.ok) throw new Error('expected both actions to be admitted');
    expect(first.permit).toMatchObject({
      app: 'pages', account: 'alice', action: 'open', admittedAt: '2026-12-29T10:00:00.000Z',
    });
    expect(second.permit.admittedAt).toBe(first.permit.admittedAt);
    expect(second.permit.id).not.toBe(first.permit.id);
  });

  it('tells a time in whole seconds that is never too early', async () => {
    const world = memoryWorld();
    const security = securityOn(world, { limits: { open: { perMinute: 1 } } });
    await world.wait(300);
    await security.admit('open', 'alice');
    await world.wait(20_000);
    expect(await security.admit('open', 'alice')).toMatchObject({ ok: false, refusal: { retryAt: '2026-12-29T10:01:01Z', retryAfterSeconds: 41 } });
  });

  it('refuses an action without a limit, an account or an application without a name', async () => {
    const world = memoryWorld();
    const security = securityOn(world);
    await expect(security.admit('toString', 'alice')).rejects.toThrow('no limit is set for the action toString');
    await expect(security.admit('open', ' ')).rejects.toThrow('account must be an opaque key');
    expect(() => createSecurity({ app: '', store: world.store, settings: resolveSecuritySettings(undefined, {}) }))
      .toThrow('app must be an opaque key');
  });

  it.each(['person@example.com', 'a'.repeat(129), 'alice\n', 'a/b'])('rejects the account identifier %j', async (account) => {
    const security = securityOn(memoryWorld());
    await expect(security.admit('open', account)).rejects.toThrow('account must be an opaque key');
    await expect(security.status(account)).rejects.toThrow('account must be an opaque key');
  });

  it('accepts a full-length opaque key and validates action names', async () => {
    const security = securityOn(memoryWorld());
    const account = 'Az0._:-_'.repeat(16);
    expect(await security.admit('open', account)).toMatchObject({ ok: true, permit: { account } });
    await expect(security.admit('bad action', account)).rejects.toThrow('action must be an opaque key');
  });
});
