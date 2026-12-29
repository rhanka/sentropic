import { expect, it } from 'vitest';
import { createWorld, DAY, HOUR, MINUTE, NAME, nothing, right } from './fixtures/domains.js';
import { onEachStore } from './fixtures/domains-stores.js';

onEachStore('two accounts and one domain', (make) => {
  it('lets only the label in the DNS decide', async () => {
    const world = createWorld(make());
    const alice = await world.ask('alice');
    const bob = await world.ask('bob');
    expect(bob).toMatchObject({ state: 'waiting_dns', problem: 'records_missing' });
    expect(bob.label).not.toBe(alice.label);
    expect(await world.lookAfter(alice.id, MINUTE, right(bob.label))).toMatchObject({ state: 'waiting_dns', problem: 'proof_missing' });
    expect(await world.lookAfter(bob.id, 0, right(bob.label))).toMatchObject({ state: 'waiting_certificate' });
    expect(await world.register.held()).toMatchObject([{ id: bob.id }]);
  });

  it('keeps the holder while both labels are there, then moves the name at once', async () => {
    const world = createWorld(make());
    const alice = await world.activate('alice');
    const bob = await world.ask('bob');
    const both = right(alice.label, bob.label);
    expect(await world.lookAfter(bob.id, DAY, both)).toMatchObject({ state: 'waiting_dns', problem: 'two_labels' });
    expect(await world.lookAfter(alice.id, 0, both)).toMatchObject({ state: 'active', problem: 'two_labels', problemSince: null });
    expect(await world.lookAfter(alice.id, DAY, both)).toMatchObject({ state: 'active' });
    expect(await world.lookAfter(bob.id, HOUR, right(bob.label))).toMatchObject({ state: 'waiting_certificate' });
    expect(await world.register.check(alice.id)).toMatchObject({ state: 'ended', endReason: 'moved', endedAt: new Date(world.now).toISOString() });
    expect(await world.register.held()).toMatchObject([{ id: bob.id }]);
  });

  it('moves the redirect of the holder too, and leaves the requests of others', async () => {
    const world = createWorld(make());
    const alice = await world.activate('alice');
    const redirect = await world.ask('alice', 'page:alice', 'example.test', NAME);
    await world.ask('carol');
    const waiting = await world.ask('carol', 'page:carol', 'example.test', NAME);
    const bob = await world.ask('bob');
    await world.lookAfter(bob.id, MINUTE, right(bob.label));
    expect(await world.store.get(alice.id)).toMatchObject({ endReason: 'moved' });
    expect(await world.store.get(redirect.id)).toMatchObject({ endReason: 'moved' });
    expect(await world.store.get(waiting.id)).toMatchObject({ state: 'waiting_dns' });
  });

  it('gives nothing for a forgotten line, a copied label or a wildcard', async () => {
    const world = createWorld(make());
    const alice = await world.activate('alice');
    await world.register.remove({ accountId: 'alice', target: 'page:alice', name: NAME });
    const bob = await world.ask('bob');
    expect(await world.lookAfter(bob.id, MINUTE, right(alice.label))).toMatchObject({ state: 'waiting_dns', problem: 'proof_missing' });
    const below = await world.ask('alice', 'page:alice', 'below.example.test');
    expect(await world.lookAfter(below.id, MINUTE, right(alice.label))).toMatchObject({ state: 'waiting_dns', problem: 'proof_missing' });
    expect(await world.register.held()).toEqual([]);
  });

  it('holds a name once for two scopes', async () => {
    const world = createWorld(make());
    const alice = await world.activate('alice');
    const preprod = world.registerFor('preprod');
    const { domain } = await preprod.ask({ accountId: 'bob', target: 'page:1', name: NAME });
    expect(await world.register.check(domain.id)).toBeNull();
    world.now += MINUTE;
    world.sight = right(domain.label);
    expect(await preprod.check(domain.id)).toMatchObject({ state: 'waiting_certificate' });
    expect(await world.register.check(alice.id)).toMatchObject({ state: 'ended', endReason: 'moved' });
  });

  it('does not move the name when the new account removed its request meanwhile', async () => {
    const world = createWorld(make());
    const alice = await world.activate('alice');
    const bob = await world.ask('bob');
    world.during = () => world.register.remove({ accountId: 'bob', target: 'page:bob', name: NAME });
    expect(await world.lookAfter(bob.id, MINUTE, right(bob.label))).toMatchObject({ state: 'ended', endReason: 'removed' });
    expect(await world.store.get(alice.id)).toMatchObject({ state: 'active' });
  });

  it('refuses a write over a record that changed', async () => {
    const world = createWorld(make());
    const { id } = await world.ask();
    const before = (await world.store.get(id))!;
    await world.lookAfter(id, MINUTE, nothing);
    expect(await world.store.save(before, { ...before, problem: null })).toBeNull();
  });
});
