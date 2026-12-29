import { expect, it } from 'vitest';
import type { DomainRecord } from '../src/domains/contract.js';
import { createWorld, DAY, HOUR, MINUTE, NAME, nothing, OTHER, right } from './fixtures/domains.js';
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

  it.each(['waiting_certificate', 'active', 'attention'])('ends a name in %s when another label has replaced ours', async (state) => {
    const world = createWorld(make());
    const { id, label } = await world.ask('alice');
    await world.lookAfter(id, MINUTE, right(label));
    if (state !== 'waiting_certificate') await world.certificateFor(id);
    if (state === 'attention') for (const wait of [DAY, HOUR]) await world.lookAfter(id, wait, nothing);
    expect(await world.store.get(id)).toMatchObject({ state });
    expect(await world.lookAfter(id, MINUTE, right(OTHER))).toMatchObject({ state: 'ended', endReason: 'moved' });
    expect(await world.register.held()).toEqual([]);
  });

  it('ends only the holder when the name moves', async () => {
    const world = createWorld(make());
    const alice = await world.activate('alice');
    const other = await world.activate('alice', 'page:2', 'example.test');
    const waiting = await world.ask('carol');
    const bob = await world.ask('bob');
    await world.lookAfter(bob.id, MINUTE, right(bob.label));
    expect(await world.store.get(alice.id)).toMatchObject({ endReason: 'moved' });
    expect(await world.store.get(other.id)).toMatchObject({ state: 'active' });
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

  it('has one holder when two scopes prove the name at the same moment', async () => {
    const world = createWorld(make());
    const alice = await world.ask('alice');
    const preprod = world.registerFor('preprod');
    const { domain: bob } = await preprod.ask({ accountId: 'bob', target: 'page:1', name: NAME });
    const proved = (record: DomainRecord): DomainRecord => ({ ...record, state: 'waiting_certificate', provedAt: record.createdAt });
    const records = await Promise.all([alice.id, bob.id].map(async (id) => (await world.store.get(id))!));
    await Promise.all(records.map((record) => world.store.save(record, proved(record))));
    expect([...await world.register.held(), ...await preprod.held()]).toHaveLength(1);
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
