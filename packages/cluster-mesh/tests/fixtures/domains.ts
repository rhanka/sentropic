import { createMemoryDomainsStore } from '../../src/domains/memory.js';
import type { DomainSight, DomainsStore } from '../../src/domains/contract.js';
import { newDomainLabel } from '../../src/domains/name.js';
import { createDomainRegister } from '../../src/domains/register.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const NAME = 'www.example.test';
/** A label of nobody in the test. */
export const OTHER = newDomainLabel();

export const START = Date.parse('2026-12-29T10:00:00.000Z');

type Answer = Extract<DomainSight, { status: 'answered' }>;
/** What the DNS says when all lines are right for these labels. */
export const right = (...labels: string[]): Answer =>
  ({ status: 'answered', labels, address: 'right', ipv6Elsewhere: false, certificateAllowed: true, seen: [] });
export const nothing: Answer = { ...right(), address: 'missing' };

/** A register on the given store, with a clock and a DNS that the test moves. */
export const createWorld = (store: DomainsStore = createMemoryDomainsStore()) => {
  const world = {
    store,
    now: START,
    looks: 0,
    sight: nothing as DomainSight,
    /** Runs while the DNS is asked. */
    during: async (): Promise<unknown> => undefined,
  };
  const registerFor = (scope: string) => createDomainRegister({
    store, scope, refused: ['platform.example'], reservedEndings: ['local'], clock: () => new Date(world.now),
    dns: { look: async () => { world.looks += 1; await world.during(); return world.sight; } },
  });
  const register = registerFor('prod');
  const ask = async (accountId = 'alice', target = `page:${accountId}`, name = NAME) =>
    (await register.ask({ accountId, target, name })).domain;
  const lookAfter = async (id: string, wait: number, sight: DomainSight) => {
    world.now += wait;
    world.sight = sight;
    return (await register.check(id))!;
  };
  const certificateFor = async (id: string, days = 60) =>
    (await register.noteCertificate(id, new Date(world.now + days * DAY).toISOString()))!;
  /** An active name of this account. */
  const activate = async (accountId = 'alice', target?: string, name?: string) => {
    const domain = await ask(accountId, target, name);
    await lookAfter(domain.id, MINUTE, right(domain.label));
    return certificateFor(domain.id);
  };
  return Object.assign(world, { register, registerFor, ask, lookAfter, certificateFor, activate });
};
