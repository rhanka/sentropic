import { expect, it } from 'vitest';
import { createDomainRegister } from '../src/domains/register.js';
import { createWorld, DAY, MINUTE, NAME, nothing, right, START } from './fixtures/domains.js';
import { onEachStore } from './fixtures/domains-stores.js';

onEachStore('asking for a domain', (make) => {
  it('gives a label without asking the DNS, and the same one when asked again', async () => {
    const world = createWorld(make());
    const domain = await world.ask('alice', 'page:1', 'WWW.Example.test.');
    expect(domain).toMatchObject({
      name: NAME, state: 'waiting_dns', problem: 'records_missing', checkedAt: null, provedAt: null,
      nextCheckAt: new Date(START + 30 * MINUTE).toISOString(), endsAt: new Date(START + 7 * DAY).toISOString(),
    });
    expect(await world.register.ask({ accountId: 'alice', target: 'page:1', name: NAME })).toEqual({ status: 'unchanged', domain });
    expect(world.looks).toBe(0);
    expect(await world.register.held()).toEqual([]);
  });

  it.each(['platform.example', 'x.platform.example', 'printer.local'])('refuses %s', async (name) => {
    await expect(createWorld(make()).ask('alice', 'page:1', name)).rejects.toMatchObject({ code: 'domain_not_allowed' });
  });

  it('cleans the refused names once, and does not start with a wrong one', async () => {
    const start = (options: object) => createDomainRegister({ store: make(), dns: { look: async () => nothing }, scope: 'prod', refused: [], ...options });
    const register = start({ refused: ['Platform.Example.', 'été.example'], reservedEndings: ['Local'] });
    for (const name of ['x.platform.example', 'été.example', 'printer.local']) {
      await expect(register.ask({ accountId: 'alice', target: 'page:1', name })).rejects.toMatchObject({ code: 'domain_not_allowed' });
    }
    for (const wrong of [{ refused: ['https://a.test'] }, { refused: ['com'] }, { reservedEndings: [''] }, { reservedEndings: ['a b'] }]) {
      expect(() => start(wrong)).toThrow('invalid_domain');
    }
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

  it('stops at twenty requests in 7 days, removed ones included', async () => {
    const world = createWorld(make());
    for (let n = 0; n < 20; n += 1) {
      await world.ask();
      if (n < 19) await world.register.remove({ accountId: 'alice', target: 'page:alice', name: NAME });
    }
    expect((await world.register.ask({ accountId: 'alice', target: 'page:alice', name: NAME })).status).toBe('unchanged');
    await expect(world.ask('alice', 'page:2', 'two.example.test')).rejects.toMatchObject({ code: 'limit_exceeded' });
    await world.ask('bob');
    await world.registerFor('preprod').ask({ accountId: 'alice', target: 'page:2', name: 'two.example.test' });
    world.now += 7 * DAY;
    await world.ask('alice', 'page:3', 'three.example.test');
  });

  it.each([[{}, 10], [{ maxDomains: 3 }, 3], [{ maxRequests: 4 }, 4]])('keeps its limits %j when all requests come at the same moment', async (limits, added) => {
    const store = make();
    const register = createDomainRegister({ store, dns: { look: async () => nothing }, scope: 'prod', refused: [], reservedEndings: [], ...limits });
    const ask = (accountId: string, n: number) => register.ask({ accountId, target: `${accountId}:${n}`, name: `n${n}.example.test` });
    const [other, ...answers] = await Promise.allSettled([ask('bob', 0), ...Array.from({ length: 15 }, (_, n) => ask('alice', n))]);
    expect(other!.status).toBe('fulfilled');
    expect(answers.filter(({ status }) => status === 'fulfilled')).toHaveLength(added);
    for (const answer of answers) if (answer.status === 'rejected') expect(answer.reason).toMatchObject({ code: 'limit_exceeded' });
    expect(await register.list('alice')).toHaveLength(added);
  });

  it('takes both limits from its options', async () => {
    const world = createWorld(make());
    const ask = (limits: object, n: number) => createDomainRegister({
      store: world.store, dns: { look: async () => right() }, scope: 'prod', refused: [], reservedEndings: [], clock: () => new Date(world.now), ...limits,
    }).ask({ accountId: 'alice', target: `page:${n}`, name: `n${n}.example.test` });
    await ask({ maxDomains: 1 }, 1);
    await expect(ask({ maxDomains: 1 }, 2)).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(ask({ maxRequests: 1 }, 2)).rejects.toMatchObject({ code: 'limit_exceeded' });
    await ask({ maxDomains: 2, maxRequests: 2 }, 2);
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

  it('ends the name of a target that is gone', async () => {
    const world = createWorld(make());
    await world.activate('alice', 'page:1');
    await world.ask('alice', 'page:2', 'two.example.test');
    expect((await world.register.endTarget('page:1')).map(({ name, endReason }) => [name, endReason]))
      .toEqual([[NAME, 'target_gone']]);
    expect(await world.registerFor('preprod').endTarget('page:2')).toEqual([]);
  });
});
