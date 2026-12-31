import { expect, it } from 'vitest';
import type { DomainSight } from '../src/domains/contract.js';
import { createDomainRegister } from '../src/domains/register.js';
import { createWorld, DAY, HOUR, MINUTE, NAME, nothing, OTHER, right } from './fixtures/domains.js';
import { onEachStore } from './fixtures/domains-stores.js';

const silent: DomainSight = { status: 'silent' };

onEachStore('checking a domain', (make) => {
  it('goes from the lines to the certificate, then serves', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    expect(await world.certificateFor(id)).toMatchObject({ state: 'waiting_dns', certificateUntil: null });
    expect(await world.lookAfter(id, MINUTE, right(label))).toMatchObject({ state: 'waiting_certificate', problem: null });
    expect(await world.register.noteCertificate(id, null)).toMatchObject({ state: 'waiting_certificate' });
    expect(await world.certificateFor(id, -1)).toMatchObject({ state: 'waiting_certificate' });
    expect(await world.certificateFor(id)).toMatchObject({ state: 'active', endsAt: null });
    expect(await world.register.held()).toMatchObject([{ id, state: 'active' }]);
  });

  it('names one problem, and keeps what was seen', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    const ok = right(label);
    const seen = [{ name: NAME, type: 'A', value: '192.0.2.9' }] as const;
    const cases: [DomainSight, string][] = [
      [nothing, 'records_missing'], [{ ...ok, address: 'elsewhere', seen }, 'points_elsewhere'],
      [{ ...ok, ipv6Elsewhere: true }, 'ipv6_points_elsewhere'], [right(), 'proof_missing'], [right(OTHER), 'proof_missing'],
      [right(`${label}.elsewhere.test`), 'proof_missing'], [right(label, OTHER), 'two_labels'], [{ ...ok, certificateAllowed: false }, 'certificate_not_allowed'],
      [{ ...ok, address: 'elsewhere', seen }, 'points_elsewhere'], [silent, 'dns_silent'],
    ];
    for (const [sight, problem] of cases) {
      expect(await world.lookAfter(id, MINUTE, sight)).toMatchObject({ state: 'waiting_dns', problem, provedAt: null });
      expect((await world.store.get(id))?.seen).toEqual(sight.status === 'answered' ? sight.seen : seen);
    }
  });

  it('gives the stored answer for 20 seconds', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    await world.lookAfter(id, 19_999, right(label));
    expect(world.looks).toBe(0);
    await world.lookAfter(id, 1, right(label));
    await world.lookAfter(id, 19_999, nothing);
    expect(world.looks).toBe(1);
  });

  it('checks every 30 minutes for a day, then every 2 hours, and ends after 7 days even in silence', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    const wait = (domain: { nextCheckAt: string | null }) => Date.parse(domain.nextCheckAt!) - world.now;
    expect(await world.register.due(10)).toEqual([]);
    expect(wait(await world.lookAfter(id, 30 * MINUTE, nothing))).toBe(30 * MINUTE);
    expect(wait(await world.lookAfter(id, DAY, silent))).toBe(2 * HOUR);
    world.now += 2 * HOUR;
    expect(await world.register.due(10)).toMatchObject([{ id }]);
    expect(await world.lookAfter(id, 6 * DAY, silent)).toMatchObject({ state: 'ended', endReason: 'expired' });
    expect(await world.register.due(10)).toEqual([]);
    expect((await world.ask()).label).toBe(label);
  });

  it('never goes back when the lines go after the proof, and says when the certificate is late', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    const { provedAt } = await world.lookAfter(id, MINUTE, right(label));
    expect(await world.lookAfter(id, HOUR + 1, right(label))).toMatchObject({ problem: 'certificate_delayed' });
    expect(await world.lookAfter(id, MINUTE, silent)).toMatchObject({ state: 'waiting_certificate', problem: 'dns_silent', provedAt });
    expect(await world.lookAfter(id, MINUTE, nothing)).toMatchObject({ state: 'waiting_certificate', problem: 'records_missing', provedAt });
    expect(await world.register.held()).toMatchObject([{ id }]);
    expect(await world.lookAfter(id, 7 * DAY, right(label))).toMatchObject({ state: 'ended', endReason: 'expired' });
  });

  it('needs two failures an hour apart for attention, and comes back with the lines', async () => {
    const world = createWorld(make());
    const { id, label } = await world.activate();
    expect(await world.lookAfter(id, DAY, nothing)).toMatchObject({ state: 'active', problem: 'records_missing' });
    expect(await world.lookAfter(id, 30 * MINUTE, nothing)).toMatchObject({ state: 'active' });
    expect(await world.lookAfter(id, 30 * MINUTE, silent)).toMatchObject({
      state: 'attention', problem: 'dns_silent', endsAt: new Date(world.now + 14 * DAY).toISOString(),
    });
    expect(await world.register.held()).toHaveLength(1);
    expect(await world.lookAfter(id, DAY, right(label))).toMatchObject({ state: 'active', problem: null, endsAt: null });
    expect(await world.lookAfter(id, 2 * HOUR, nothing)).toMatchObject({ state: 'active' });
  });

  it.each([['without its lines', nothing], ['on a silent DNS', silent]])('ends after 14 days of attention %s', async (_, sight) => {
    const world = createWorld(make());
    const { id } = await world.activate();
    await world.lookAfter(id, DAY, sight);
    await world.lookAfter(id, HOUR, sight);
    expect(await world.lookAfter(id, 14 * DAY - 1, sight)).toMatchObject({ state: 'attention' });
    expect(await world.lookAfter(id, MINUTE, sight)).toMatchObject({ state: 'ended', endReason: 'lines_gone' });
  });

  it('checks an active name every day, and an hour later while it shows a problem', async () => {
    const world = createWorld(make());
    const { id, label } = await world.activate();
    for (const [sight, wait] of [[right(label), DAY], [right(label, OTHER), HOUR], [silent, HOUR], [right(label), DAY]] as const) {
      const { nextCheckAt } = await world.lookAfter(id, MINUTE, sight);
      expect(Date.parse(nextCheckAt!) - world.now).toBe(wait);
    }
  });

  it.each([['right lines', true, DAY], ['a problem', false, HOUR]])('goes on when a copy with a clock 30 days ahead wrote the last check, with %s', async (_, ok, wait) => {
    const world = createWorld(make());
    const { id, label } = await world.activate();
    const sight = ok ? right(label) : nothing;
    await world.lookAfter(id, 30 * DAY, sight);
    world.now -= 30 * DAY;
    expect(await world.register.due(10)).toMatchObject([{ id }]);
    const looks = world.looks;
    const { state, nextCheckAt } = await world.lookAfter(id, 0, sight);
    expect(world.looks).toBe(looks + 1);
    expect(state).toBe('active');
    expect(Date.parse(nextCheckAt!) - world.now).toBe(wait);
    expect(await world.register.due(10)).toEqual([]);
  });

  it('warns 10 days before the end of the certificate, until a new one is seen', async () => {
    const world = createWorld(make());
    const { id, label } = await world.activate();
    expect(await world.lookAfter(id, 50 * DAY, right(label))).toMatchObject({ state: 'active', problem: null });
    expect(await world.lookAfter(id, DAY, right(label))).toMatchObject({ state: 'active', problem: 'certificate_expiring' });
    expect(await world.certificateFor(id)).toMatchObject({ state: 'active', problem: null });
  });

  it('keeps a removal made while the DNS was asked', async () => {
    const world = createWorld(make());
    const { id, label } = await world.ask();
    world.during = () => world.register.remove({ accountId: 'alice', target: 'page:alice', name: NAME });
    expect(await world.lookAfter(id, MINUTE, right(label))).toMatchObject({ state: 'ended', endReason: 'removed' });
  });

  it('goes on after a restart in each state', async () => {
    const world = createWorld(make());
    const restarted = async (id: string, sight: DomainSight, wait: number) => {
      world.now += wait;
      return createDomainRegister({ store: world.store, scope: 'prod', refused: [], clock: () => new Date(world.now), dns: { look: async () => sight } }).check(id);
    };
    const { id, label } = await world.ask();
    expect(await restarted(id, right(label), MINUTE)).toMatchObject({ state: 'waiting_certificate' });
    expect(await restarted(id, right(label), MINUTE)).toMatchObject({ state: 'waiting_certificate' });
    await world.certificateFor(id);
    expect(await restarted(id, nothing, DAY)).toMatchObject({ state: 'active' });
    expect(await restarted(id, nothing, HOUR)).toMatchObject({ state: 'attention' });
    expect(await restarted(id, nothing, 14 * DAY)).toMatchObject({ state: 'ended' });
    expect(await restarted(id, right(label), DAY)).toMatchObject({ state: 'ended' });
  });
});
