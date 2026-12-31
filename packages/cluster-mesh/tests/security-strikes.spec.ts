import { expect, it } from 'vitest';
import type { Security } from '../src/security/security.js';
import { HOUR, MINUTE, onEachStore, permitFor, securityOn, START } from './fixtures/security-stores.js';

const bad = (ref: string) => ({ ref, reasons: [{ code: 'collects', path: 'index.html', line: 42 }] });

const report = async (security: Security, ref: string) => security.strike(await permitFor(security), bad(ref));

onEachStore('security strikes', (open) => {
  it('closes the account, says until when and why, and opens by itself', async () => {
    const world = open();
    const security = securityOn(world, { limits: { publish: { perMinute: 1, perDay: 1 } } });
    expect(await security.status('alice')).toBeUndefined();
    const refusal = await report(security, 'v1');
    expect(refusal).toMatchObject({ code: 'suspended', reasons: bad('v1').reasons });
    expect(refusal!.retryAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(refusal!.retryAfterSeconds).toBeGreaterThan(290);
    expect(refusal!.retryAfterSeconds).toBeLessThanOrEqual(301);
    expect(await security.status('bob')).toBeUndefined();
    expect(await securityOn(world, undefined, 'other').status('alice')).toBeUndefined();
    expect(await security.admit('publish', 'alice')).toMatchObject({ ok: false, refusal: { code: 'suspended', reasons: bad('v1').reasons } });
    await world.wait(5 * MINUTE);
    expect(await security.admit('publish', 'alice')).toMatchObject({ ok: true });
    expect(await security.status('alice')).toBeUndefined();
  });

  it('keeps the reasons of the strike that closed, whatever comes during the suspension', async () => {
    const world = open();
    const security = securityOn(world);
    const pending = await permitFor(security);
    await report(security, 'v1');
    await world.wait(4 * MINUTE);
    expect(await security.strike(pending, { ref: 'v2', reasons: [{ code: 'administrator' }] })).toMatchObject({ reasons: [{ code: 'collects' }] });
    await world.wait(MINUTE);
    expect(await security.status('alice')).toBeUndefined();
    expect((await report(security, 'v2'))!.retryAfterSeconds).toBeGreaterThan(14 * 60);
  });

  it('keeps a delayed result from an earlier admission as a trace after reopening', async () => {
    const world = open();
    const security = securityOn(world);
    const pending = await permitFor(security);
    await report(security, 'first');
    await world.wait(5 * MINUTE);
    expect(await security.strike(pending, bad('second'))).toBeUndefined();
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { minutes: 15 } });
    expect((await world.store.strikes(pending)).strikes).toMatchObject([
      { ref: 'first', trace: false }, { ref: 'second', admittedAt: pending.admittedAt, trace: true },
    ]);
    expect((await report(security, 'second'))?.retryAfterSeconds).toBe(15 * 60);
  });

  it('can safely retry a report when the read after its write fails', async () => {
    const world = open();
    const security = securityOn(world);
    const permit = await permitFor(security);
    const interrupted = securityOn({ ...world, store: {
      ...world.store,
      async readSuspension() { throw new Error('read interrupted'); },
    } });
    expect(await interrupted.strike(permit, bad('first'))).toMatchObject({ code: 'protection_unavailable', retryAfterSeconds: 5 });
    await world.wait(5 * MINUTE);
    expect(await security.strike(permit, bad('first'))).toBeUndefined();
    expect((await world.store.strikes(permit)).strikes).toMatchObject([
      { admissionId: permit.id, trace: false }, { admissionId: permit.id, trace: true },
    ]);
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { minutes: 15 } });
  });

  it('reads the current step after a large expired history and skips old traces', async () => {
    const world = open();
    const account = { app: 'pages', account: 'alice' };
    const settings = { stepsMinutes: [1, 5], rememberHours: 24 };
    const admittedAt = new Date(START).toISOString();
    await Promise.all(Array.from({ length: 96 }, (_, index) =>
      world.store.addStrike(account, { ...bad(`old-${index}`), admissionId: `old-${index}`, admittedAt }, settings)));
    await world.wait(26 * HOUR);
    expect((await world.store.readSuspension(account, settings)).last).toBeUndefined();
    const security = securityOn(world, { suspension: settings });
    expect(await report(security, 'current')).toMatchObject({ code: 'suspended' });
    await world.store.addStrike(account, { ...bad('trace'), admissionId: 'trace', admittedAt }, settings);
    const { last } = await world.store.readSuspension(account, settings);
    expect(last).toMatchObject({ step: 1, strike: { ref: 'current' } });
    expect(await security.status('alice')).toMatchObject({ reasons: bad('current').reasons });
  });

  it('waits for an administrator after the last step, then opens at once and remembers the step', async () => {
    const world = open();
    const security = securityOn(world, { suspension: { stepsMinutes: [1] } });
    await report(security, 'v1');
    await world.wait(MINUTE);
    const refusal = await report(security, 'v2');
    expect(refusal).toEqual({ code: 'administrator_required', reasons: bad('v2').reasons, retryAt: null, retryAfterSeconds: null });
    await world.wait(100 * HOUR);
    expect(await security.status('alice')).toEqual(refusal);
    await security.lift('alice', 'admin');
    expect(await security.status('alice')).toBeUndefined();
    await world.wait(23 * HOUR);
    expect(await report(security, 'v3')).toMatchObject({ code: 'administrator_required' });
    await security.lift('alice', 'admin');
    await world.wait(25 * HOUR);
    expect(await report(security, 'v4')).toMatchObject({ code: 'suspended' });
  });

  it('gives the step back when a false alarm is cancelled', async () => {
    const world = open();
    const security = securityOn(world);
    await report(security, 'v1');
    await security.cancel('alice', 'v2', 'admin');
    await security.cancel('bob', 'v1', 'admin');
    expect(await security.status('alice')).toMatchObject({ code: 'suspended' });
    await security.cancel('alice', 'v1', 'admin');
    expect(await security.status('alice')).toBeUndefined();
    expect((await report(security, 'v1'))!.retryAfterSeconds).toBeLessThanOrEqual(301);
  });

  it.each(['suspended', 'administrator_required'])('cancels a %s closure immediately when a trace exists', async (code) => {
    const world = open();
    const security = securityOn(world, { suspension: { stepsMinutes: [1] } });
    const needsAdmin = code === 'administrator_required';
    if (needsAdmin) {
      await report(security, 'previous');
      await world.wait(MINUTE);
    }
    const pending = await permitFor(security);
    expect(await report(security, 'closing')).toMatchObject({ code });
    await world.wait(10_000);
    await security.strike(pending, bad('trace'));
    await security.cancel('alice', 'closing', 'admin');
    const next = needsAdmin ? { administrator: true } : { minutes: 1 };
    expect(await security.state('alice')).toEqual({ suspension: undefined, next });
    expect(await security.admit('publish', 'alice')).toMatchObject({ ok: true });
  });

  it('reports the next suspension before, during, and after the remembered steps', async () => {
    const world = open();
    const security = securityOn(world, { suspension: { stepsMinutes: [1, 2] } });
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { minutes: 1 } });
    await report(security, 'v1');
    expect(await security.state('alice')).toMatchObject({ suspension: { code: 'suspended' }, next: { minutes: 2 } });
    await security.lift('alice', 'admin');
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { minutes: 2 } });
    await report(security, 'v2');
    expect((await security.state('alice')).next).toEqual({ administrator: true });
    await world.wait(2 * MINUTE + 24 * HOUR);
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { minutes: 1 } });
  });

  it('stays open when the strike of a lifted suspension is cancelled, even with another strike during it', async () => {
    const world = open();
    const security = securityOn(world);
    const pending = await permitFor(security);
    await report(security, 'v1');
    await world.wait(MINUTE);
    await security.strike(pending, bad('v2'));
    await security.lift('alice', 'admin');
    await security.cancel('alice', 'v1', 'admin');
    expect(await security.status('alice')).toBeUndefined();
  });

  it.each(['expired', 'lifted'])('stays open when cancelling would promote a trace after a suspension %s', async (ending) => {
    const world = open();
    const security = securityOn(world);
    const pending = await permitFor(security);
    await report(security, 'v1');
    await world.wait(4 * MINUTE);
    await security.strike(pending, bad('v2'));
    await world.wait(2 * MINUTE);
    if (ending === 'lifted') {
      await report(security, 'v3');
      await world.wait(MINUTE);
      await security.lift('alice', 'admin');
    }
    expect(await security.status('alice')).toBeUndefined();
    await security.cancel('alice', 'v1', 'admin');
    expect(await security.status('alice')).toBeUndefined();
    const { strikes } = await world.store.strikes({ app: 'pages', account: 'alice' });
    expect(strikes.find(({ ref }) => ref === 'v2')).toMatchObject({ trace: true });
  });

  it('changes nothing when an open account is lifted, and asks who decides', async () => {
    const world = open();
    const security = securityOn(world);
    await report(security, 'v1');
    await world.wait(6 * MINUTE);
    await security.lift('alice', 'admin');
    expect((await world.store.strikes({ app: 'pages', account: 'alice' })).strikes).toMatchObject([{ ref: 'v1', liftedAt: null }]);
    await expect(security.lift('alice', '')).rejects.toThrow('by is required');
  });

  it('keeps the actors and times of the first lift and cancellation', async () => {
    const world = open();
    const security = securityOn(world);
    const permit = await permitFor(security);
    await security.strike(permit, bad('v1'));
    await security.lift('alice', 'lift-admin');
    await world.wait(MINUTE);
    await security.cancel('alice', 'v1', 'cancel-admin');
    await security.cancel('alice', 'v1', 'later-admin');
    expect((await world.store.strikes(permit)).strikes).toMatchObject([{
      liftedAt: permit.admittedAt, liftedBy: 'lift-admin',
      cancelledAt: new Date(Date.parse(permit.admittedAt) + MINUTE).toISOString(), cancelledBy: 'cancel-admin',
    }]);
  });
});
