import type { DomainRecord, DomainsStore } from './contract.js';
import { at, DAY, iso } from './rules.js';

/** In-memory store, with the same rules as the PostgreSQL one. */
export const createMemoryDomainsStore = (): DomainsStore => {
  const records = new Map<string, DomainRecord>();
  const put = (record: DomainRecord): DomainRecord => {
    const copy = Object.freeze({ ...record, seen: Object.freeze(record.seen.map((seen) => Object.freeze({ ...seen }))) });
    records.set(copy.id, copy);
    return copy;
  };
  const live = (): DomainRecord[] => [...records.values()].filter((record) => record.endedAt === null);
  const isHeld = (record: DomainRecord): boolean => record.provedAt !== null;
  const byName = (a: DomainRecord, b: DomainRecord): number => (a.name < b.name ? -1 : 1);
  const end = (record: DomainRecord, reason: DomainRecord['endReason'], now: string | null): DomainRecord =>
    put({ ...record, state: 'ended', nextCheckAt: null, endedAt: now, endReason: reason });

  return Object.freeze<DomainsStore>({
    async insert(record, { maxDomains, maxRequests, since }) {
      const asked = [...records.values()].filter((other) => other.scope === record.scope && other.accountId === record.accountId);
      if (asked.filter((other) => other.endedAt === null).length >= maxDomains
        || asked.filter((other) => other.createdAt > since).length >= maxRequests) return 'limit_exceeded';
      if (live().some((other) => (other.name === record.name && other.accountId === record.accountId)
        || (other.scope === record.scope && other.target === record.target))) return 'in_the_way';
      put(record);
      return 'added';
    },
    get: async (id) => records.get(id) ?? null,
    async listAccount(accountId, endedAfter) {
      const last = new Map<string, DomainRecord>();
      for (const record of records.values()) {
        if (record.accountId !== accountId || (record.endedAt !== null && record.endedAt <= endedAfter)) continue;
        const key = `${record.scope} ${record.name}`;
        const other = last.get(key);
        if (!other || record.endedAt === null || (other.endedAt !== null && record.endedAt > other.endedAt)) last.set(key, record);
      }
      return [...last.values()].sort(byName);
    },
    listDue: async (scope, now, limit) => live()
      .filter((record) => record.scope === scope && record.nextCheckAt !== null
        && (record.nextCheckAt <= now || record.nextCheckAt > iso(at(now) + DAY)))
      .sort((a, b) => (a.nextCheckAt! < b.nextCheckAt! ? -1 : 1)).slice(0, limit),
    listHeld: async (scope) => live().filter((record) => record.scope === scope && isHeld(record)).sort(byName),
    async save(previous, next) {
      const now = records.get(previous.id);
      if (!now || now.endedAt !== null || now.state !== previous.state || now.provedAt !== previous.provedAt
        || now.checkedAt !== previous.checkedAt || now.problemSince !== previous.problemSince
        || now.certificateUntil !== previous.certificateUntil) return null;
      if (previous.provedAt === null && next.provedAt !== null) {
        const holder = live().find((record) => record.name === now.name && isHeld(record));
        if (holder) end(holder, 'moved', next.provedAt);
      }
      return put(next);
    },
    async end({ scope, target, only }, reason, now) {
      return live().filter((record) => record.scope === scope && record.target === target && (!only
        || (record.accountId === only.accountId && record.name === only.name)))
        .sort(byName).map((record) => end(record, reason, now));
    },
  });
};
