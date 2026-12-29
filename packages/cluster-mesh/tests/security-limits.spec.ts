import { describe, expect, it } from 'vitest';
import { createSecurity } from '../src/security/security.js';
import { HOUR, memoryWorld, MINUTE, onEachStore, securityOn } from './fixtures/security-stores.js';

const times = async (count: number, act: () => Promise<unknown>): Promise<number> =>
  (await Promise.all(Array.from({ length: count }, act))).filter((refusal) => refusal === undefined).length;

onEachStore('security limits', (open) => {
  it('makes the 11th use in a minute wait, and counts each account and action apart', async () => {
    const world = open();
    const security = securityOn(world);
    expect(await times(10, () => security.admit('publish', 'alice'))).toBe(10);
    const refusal = await security.admit('publish', 'alice');
    expect(refusal).toMatchObject({ code: 'rate_limited', reasons: [], limit: { action: 'publish', uses: 10, per: 'minute' } });
    expect(refusal!.retryAfterSeconds).toBeGreaterThan(50);
    expect(refusal!.retryAfterSeconds).toBeLessThanOrEqual(61);
    expect(await security.admit('publish', 'bob')).toBeUndefined();
    expect(await security.admit('open', 'alice')).toBeUndefined();
    expect(await securityOn(world, undefined, 'other').admit('publish', 'alice')).toBeUndefined();
    await world.wait(MINUTE);
    expect(await security.admit('publish', 'alice')).toBeUndefined();
  });

  it('does not count a refused use and reports the full day limit', async () => {
    const world = open();
    const security = securityOn(world, { limits: { open: { perMinute: 2, perDay: 3 } } });
    expect(await times(50, () => security.admit('open', 'alice'))).toBe(2);
    await world.wait(MINUTE);
    expect(await security.admit('open', 'alice')).toBeUndefined();
    const refusal = await security.admit('open', 'alice');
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
    const refusal = await security.admit('open', 'alice');
    expect(refusal?.limit).toEqual({ action: 'open', uses: 2, per: 'minute' });
    expect(refusal!.retryAfterSeconds).toBeGreaterThan(50);
  });
});

describe('security limits', () => {
  it('tells a time in whole seconds that is never too early', async () => {
    const world = memoryWorld();
    const security = securityOn(world, { limits: { open: { perMinute: 1 } } });
    await world.wait(300);
    await security.admit('open', 'alice');
    await world.wait(20_000);
    expect(await security.admit('open', 'alice')).toMatchObject({ retryAt: '2026-12-29T10:01:01Z', retryAfterSeconds: 41 });
  });

  it('refuses an action without a limit, an account or an application without a name', async () => {
    const world = memoryWorld();
    const security = securityOn(world);
    await expect(security.admit('toString', 'alice')).rejects.toThrow('no limit is set for the action toString');
    await expect(security.admit('open', ' ')).rejects.toThrow('account is required');
    expect(() => createSecurity({ app: '', store: world.store, settings: { limits: {}, suspension: { stepsMinutes: [5], rememberHours: 24 } } }))
      .toThrow('app is required');
  });
});
