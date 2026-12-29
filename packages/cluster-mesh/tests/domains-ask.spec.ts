import { expect, it } from 'vitest';
import { createWorld, DAY, MINUTE, NAME, right, START } from './fixtures/domains.js';
import { onEachStore } from './fixtures/domains-stores.js';

onEachStore('asking for a domain', (make) => {
  it('gives a label without asking the DNS, and the same one when asked again', async () => {
    const world = createWorld(make());
    const domain = await world.ask('alice', 'page:1', 'WWW.Example.test.');
    expect(domain).toMatchObject({
      name: NAME, state: 'waiting_dns', problem: 'records_missing', checkedAt: null, provedAt: null,
      nextCheckAt: new Date(START + 5 * MINUTE).toISOString(), endsAt: new Date(START + 7 * DAY).toISOString(),
    });
    expect(await world.register.ask({ accountId: 'alice', target: 'page:1', name: NAME })).toEqual({ status: 'unchanged', domain });
    expect(world.looks).toBe(0);
    expect(await world.register.held()).toEqual([]);
  });

  it.each(['platform.example', 'x.platform.example', 'printer.local'])('refuses %s', async (name) => {
    await expect(createWorld(make()).ask('alice', 'page:1', name)).rejects.toMatchObject({ code: 'domain_not_allowed' });
  });

  it('keeps one domain per target and one target per domain, and names the record in the way', async () => {
    const world = createWorld(make());
    const { id } = await world.ask('alice', 'page:1');
    await expect(world.ask('alice', 'page:1', 'other.example.test')).rejects.toMatchObject({ code: 'target_has_domain', record: { id } });
    await expect(world.ask('alice', 'page:2')).rejects.toMatchObject({ code: 'domain_on_other_target', record: { target: 'page:1' } });
    await expect(world.registerFor('preprod').ask({ accountId: 'alice', target: 'page:1', name: NAME }))
      .rejects.toMatchObject({ code: 'domain_on_other_target' });
    await expect(world.ask('bob', 'page:1', 'bob.example.test')).rejects.toMatchObject({ code: 'target_has_domain', record: null });
  });

  it('answers one record to two calls at the same time', async () => {
    const world = createWorld(make());
    const [first, second] = await Promise.all([world.ask(), world.ask()]);
    expect(first).toEqual(second);
    expect(await world.register.list('alice')).toHaveLength(1);
  });

  it('stops at ten domains, and a removed one leaves its place', async () => {
    const world = createWorld(make());
    for (let n = 0; n < 10; n += 1) await world.ask('alice', `page:${n}`, `n${n}.example.test`);
    await expect(world.ask('alice', 'page:10', 'n10.example.test')).rejects.toMatchObject({ code: 'limit_exceeded' });
    await world.ask('bob');
    await world.register.remove({ accountId: 'alice', target: 'page:0', name: 'n0.example.test' });
    await world.ask('alice', 'page:10', 'n10.example.test');
  });

  it('removes only for the right account and target, once', async () => {
    const world = createWorld(make());
    const { id } = await world.activate('alice', 'page:1');
    expect(await world.register.remove({ accountId: 'bob', target: 'page:1', name: NAME })).toEqual([]);
    expect(await world.register.remove({ accountId: 'alice', target: 'page:2', name: NAME })).toEqual([]);
    const removal = { accountId: 'alice', target: 'page:1', name: NAME };
    expect(await world.register.remove(removal)).toMatchObject([{ id, state: 'ended', endReason: 'removed', nextCheckAt: null }]);
    expect(await world.register.remove(removal)).toEqual([]);
    expect(await world.register.held()).toEqual([]);
    expect(await world.register.check(id)).toMatchObject({ state: 'ended' });
    expect(await world.certificateFor(id)).toMatchObject({ state: 'ended' });
  });

  it('gives the same label for 30 days after the end, then a new one', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    const removal = { accountId: 'alice', target: 'page:alice', name: NAME };
    await world.register.remove(removal);
    world.now += 30 * DAY - 1;
    const again = await world.ask();
    expect(again.label).toBe(label);
    expect(again.id).not.toBe(id);
    expect(await world.register.list('alice')).toMatchObject([{ id: again.id }]);
    await world.register.remove(removal);
    world.now += 30 * DAY;
    expect(await world.register.list('alice')).toEqual([]);
    expect((await world.ask()).label).not.toBe(label);
  });

  it('shares the label in a pair, and ends the pair with its main name', async () => {
    const world = createWorld(make());
    await expect(world.ask('alice', 'page:1', 'example.test', NAME)).rejects.toMatchObject({ code: 'main_name_missing' });
    const main = await world.ask('alice', 'page:1');
    const other = await world.ask('alice', 'page:1', 'example.test', NAME);
    expect(other).toMatchObject({ label: main.label, redirectTo: NAME });
    await expect(world.ask('alice', 'page:1', 'third.example.test', NAME)).rejects.toMatchObject({ code: 'target_has_domain' });
    expect(await world.lookAfter(other.id, MINUTE, right(main.label))).toMatchObject({ state: 'waiting_certificate' });
    expect(await world.lookAfter(main.id, 7 * DAY, right(main.label))).toMatchObject({ state: 'ended', endReason: 'expired' });
    expect(await world.register.check(other.id)).toMatchObject({ state: 'ended', endReason: 'expired' });
  });

  it('ends all names of a target that is gone', async () => {
    const world = createWorld(make());
    await world.activate('alice', 'page:1');
    await world.ask('alice', 'page:1', 'example.test', NAME);
    await world.ask('alice', 'page:2', 'two.example.test');
    expect((await world.register.endTarget('page:1')).map(({ name, endReason }) => [name, endReason]))
      .toEqual([['example.test', 'target_gone'], [NAME, 'target_gone']]);
    expect(await world.registerFor('preprod').endTarget('page:2')).toEqual([]);
  });
});
