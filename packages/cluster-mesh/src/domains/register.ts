import { randomUUID } from 'node:crypto';
import { DomainError, type DomainLookup, type DomainRecord, type DomainsStore } from './contract.js';
import { isDomainWithin, newDomainLabel, requireDomainName, RESERVED_DOMAIN_ENDINGS } from './name.js';
import { afterLook, at, certificateProblem, ended, endOf, iso, isWaiting, LABEL_LIFE, MINUTE, nextCheck, REQUESTS_TIME, STORED_ANSWER } from './rules.js';

/** A record as answered: `problem` also covers the certificate, `endsAt` is the end if nothing gets better. */
export interface Domain extends DomainRecord {
  readonly endsAt: string | null;
}

export interface DomainAsk {
  readonly accountId: string;
  readonly target: string;
  readonly name: string;
}

export interface DomainRegisterOptions {
  readonly store: DomainsStore;
  readonly dns: DomainLookup;
  readonly scope: string;
  /** Names of the host and its operator, refused with all names below them. In an instance: `refusedDomains` of the slot. */
  readonly refused: readonly string[];
  readonly reservedEndings?: readonly string[];
  /** Names of one account at once. Default: 10. */
  readonly maxDomains?: number;
  /** Requests of one account in 7 days, removed ones included. Default: 20. */
  readonly maxRequests?: number;
  readonly clock?: () => Date;
}

export interface DomainRegister {
  /** Never asks the DNS. The host has already checked that the account owns the target. */
  ask(input: DomainAsk): Promise<{ readonly status: 'added' | 'unchanged'; readonly domain: Domain }>;
  /** Looks at the DNS and moves the record. Within 20 seconds of the last look, the stored answer. */
  check(id: string): Promise<Domain | null>;
  /** Tells the end date of the certificate seen on the entry point, or null when there is none. */
  noteCertificate(id: string, validUntil: string | null): Promise<Domain | null>;
  /** Answers the ended names; none when there was nothing to remove. */
  remove(input: { readonly accountId: string; readonly target: string; readonly name: string }): Promise<readonly Domain[]>;
  /** For a target that exists no more. */
  endTarget(target: string): Promise<readonly Domain[]>;
  /** Names of the account: live, or ended less than 30 days ago and not asked again. */
  list(accountId: string): Promise<readonly Domain[]>;
  due(limit: number): Promise<readonly Domain[]>;
  /** Proved names, which need a route. Serve those in `active` and `attention`. */
  held(): Promise<readonly Domain[]>;
}

/** One register per scope. It decides who holds a name; the host creates the routes and serves. */
export const createDomainRegister = (options: DomainRegisterOptions): DomainRegister => {
  const { store, scope, maxDomains = 10, maxRequests = 20 } = options;
  // Cleaned once, as the names asked: a wrong value stops the start. An ending has one part or more.
  const refused = [
    ...options.refused.map(requireDomainName),
    ...(options.reservedEndings ?? RESERVED_DOMAIN_ENDINGS).map((ending) => requireDomainName(`x.${ending}`).slice(2)),
  ];
  const time = (): number => (options.clock?.() ?? new Date()).getTime();
  const shown = (record: DomainRecord, now = time()): Domain => {
    const end = endOf(record);
    return Object.freeze({ ...record, problem: record.problem ?? certificateProblem(record, now), endsAt: end === null ? null : iso(end) });
  };
  const allShown = (records: readonly DomainRecord[]): readonly Domain[] => {
    const now = time();
    return records.map((record) => shown(record, now));
  };
  /** When another call changed the record meanwhile, its result stands. */
  const save = async (previous: DomainRecord, next: DomainRecord): Promise<Domain | null> => {
    const record = (await store.save(previous, next)) ?? (await store.get(previous.id));
    return record && shown(record);
  };
  const get = async (id: string): Promise<DomainRecord | null> => {
    const record = await store.get(id);
    return record?.scope === scope ? record : null;
  };

  const tryAsk = async (input: DomainAsk, name: string) => {
    const now = time();
    const known = await store.listAccount(input.accountId, iso(now - LABEL_LIFE));
    const live = known.filter((record) => record.endedAt === null);
    const same = live.find((record) => record.name === name);
    if (same && (same.scope !== scope || same.target !== input.target)) throw new DomainError('domain_on_other_target', same);
    if (same) return { status: 'unchanged' as const, domain: shown(same, now) };
    const inTheWay = live.find((record) => record.scope === scope && record.target === input.target);
    if (inTheWay) throw new DomainError('target_has_domain', inTheWay);
    const before = known.find((record) => record.scope === scope && record.name === name);
    const record: DomainRecord = {
      id: randomUUID(), scope, name, accountId: input.accountId, target: input.target,
      label: before?.label ?? newDomainLabel(),
      state: 'waiting_dns', problem: 'records_missing', seen: [], certificateUntil: null, provedAt: null, checkedAt: null,
      nextCheckAt: iso(now + 30 * MINUTE), problemSince: null, createdAt: iso(now), endedAt: null, endReason: null,
    };
    const result = await store.insert(record, { maxDomains, maxRequests, since: iso(now - REQUESTS_TIME) });
    return result === 'added' ? { status: result, domain: shown(record, now) } : result;
  };

  return Object.freeze<DomainRegister>({
    async ask(input) {
      const name = requireDomainName(input.name);
      if (isDomainWithin(name, refused)) throw new DomainError('domain_not_allowed');
      // A second try reads what another call wrote meanwhile.
      let result = await tryAsk(input, name);
      if (typeof result === 'string') result = await tryAsk(input, name);
      // Only a limit, or a name of another account on the same target, is left.
      if (typeof result === 'string') throw new DomainError(result === 'in_the_way' ? 'target_has_domain' : result);
      return result;
    },

    async check(id) {
      const record = await get(id);
      if (!record || record.state === 'ended') return record && shown(record);
      const start = time();
      if (isWaiting(record) && start >= endOf(record)!) return save(record, ended(record, 'expired', start));
      // Below zero, another copy with a clock ahead wrote the time: it says nothing about the age.
      const age = start - at(record.checkedAt ?? record.createdAt);
      if (age >= 0 && age < STORED_ANSWER) return shown(record, start);
      const sight = await options.dns.look(record.name);
      return save(record, afterLook(record, sight, time()));
    },

    async noteCertificate(id, validUntil) {
      const record = await get(id);
      if (!record) return null;
      const now = time();
      const holds = record.state !== 'ended' && record.provedAt !== null;
      if (!holds || validUntil === null || !(at(validUntil) > now)) return shown(record, now);
      const certificateUntil = iso(at(validUntil));
      if (record.state !== 'waiting_certificate') {
        return record.certificateUntil === certificateUntil ? shown(record, now) : save(record, { ...record, certificateUntil });
      }
      const active: DomainRecord = { ...record, state: 'active', certificateUntil };
      return save(record, { ...active, nextCheckAt: nextCheck(active, now) });
    },

    async remove({ accountId, target, name }) {
      const only = { accountId, name: requireDomainName(name) };
      return allShown(await store.end({ scope, target, only }, 'removed', iso(time())));
    },
    endTarget: async (target) => allShown(await store.end({ scope, target }, 'target_gone', iso(time()))),
    list: async (accountId) => allShown((await store.listAccount(accountId, iso(time() - LABEL_LIFE))).filter((record) => record.scope === scope)),
    due: async (limit) => allShown(await store.listDue(scope, iso(time()), limit)),
    held: async () => allShown(await store.listHeld(scope)),
  });
};
