import { expect, it } from 'vitest';
import { HOUR, MINUTE, onEachStore, permitFor, securityOn } from './fixtures/security-stores.js';

const bad = (ref: string) => ({ ref, reasons: [{ code: ref }] });
const YEAR = 365 * 24 * HOUR;

onEachStore('security purge', (open) => {
  it('removes only this app’s quota rows idle for at least two days', async () => {
    const world = open();
    const security = securityOn(world);
    const other = securityOn(world, undefined, 'other');
    await security.admit('open', 'alice');
    await security.admit('open', 'bob');
    await other.admit('open', 'alice');
    await world.wait(30_000);
    await security.admit('open', 'alice');
    await world.wait(48 * HOUR - 30_000);
    expect(await security.purge()).toMatchObject({ counts: 1 });
    expect(await security.purge()).toMatchObject({ counts: 0 });
    expect(await other.purge()).toMatchObject({ counts: 1 });
    await world.wait(30_000);
    expect(await security.purge()).toMatchObject({ counts: 1 });
    expect(await security.admit('open', 'alice')).toMatchObject({ ok: true });
  });

  it('records a report beyond the admission retention period as a trace', async () => {
    const world = open();
    const security = securityOn(world);
    const permit = await permitFor(security);
    await world.wait(YEAR);
    expect(await security.strike(permit, { ref: 'delayed', reasons: [] })).toBeUndefined();
    expect((await world.store.strikes(permit)).strikes).toMatchObject([{ ref: 'delayed', trace: true }]);
  });

  it('prunes expired history before a new suspension and retains recent report traces', async () => {
    const world = open();
    const security = securityOn(world);
    const old = await permitFor(security);
    await security.strike(old, bad('old'));
    await world.wait(YEAR);
    const fresh = await permitFor(security);
    await security.strike(fresh, bad('fresh'));
    await security.strike(old, bad('repeated'));
    expect(await security.purge()).toEqual({ counts: 0, strikes: 1 });
    expect(await security.state('alice')).toMatchObject({ suspension: { reasons: bad('fresh').reasons }, next: { minutes: 15 } });
    expect((await world.store.strikes(old)).strikes).toMatchObject([
      { ref: 'fresh', trace: false }, { ref: 'repeated', trace: true },
    ]);
  });

  it('preserves the older steps of an active or remembered suspension', async () => {
    const world = open();
    const security = securityOn(world, { suspension: { stepsMinutes: [1] } });
    const pending = await permitFor(security);
    await security.strike(await permitFor(security), bad('first'));
    await security.strike(pending, bad('trace'));
    await world.wait(MINUTE);
    await security.strike(await permitFor(security), bad('administrator'));
    await world.wait(YEAR);
    expect(await security.purge()).toEqual({ counts: 1, strikes: 1 });
    expect(await security.status('alice')).toMatchObject({ code: 'administrator_required', reasons: bad('administrator').reasons });
    await security.lift('alice', 'admin');
    expect(await security.purge()).toEqual({ counts: 0, strikes: 0 });
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { administrator: true } });
    await world.wait(24 * HOUR);
    expect(await security.purge()).toEqual({ counts: 0, strikes: 2 });
    expect(await security.state('alice')).toEqual({ suspension: undefined, next: { minutes: 1 } });
  });
});
