import { expect, it } from 'vitest';
import { HOUR, onEachStore, permitFor, securityOn } from './fixtures/security-stores.js';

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
    await world.wait(365 * 24 * HOUR);
    expect(await security.strike(permit, { ref: 'delayed', reasons: [] })).toBeUndefined();
    expect((await world.store.strikes(permit)).strikes).toMatchObject([{ ref: 'delayed', trace: true }]);
  });
});
