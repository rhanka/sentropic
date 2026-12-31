import type { SecurityAccount, SecurityStore, StoredStrike } from './contract.js';
import { activeSuspension, lastSuspensionStep } from './suspension.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TRACE_RETENTION = 365 * DAY;
const compareStrikes = (left: StoredStrike, right: StoredStrike): number => {
  const timeOrder = Date.parse(left.at) - Date.parse(right.at);
  if (timeOrder !== 0 || left.id === right.id) return timeOrder;
  return BigInt(left.id) < BigInt(right.id) ? -1 : 1;
};

export interface MemorySecurityStoreOptions {
  readonly now?: () => Date;
}

/** In-memory store, with the same rules as the PostgreSQL one. */
export const createMemorySecurityStore = ({ now = () => new Date() }: MemorySecurityStoreOptions = {}): SecurityStore => {
  type Windows = {
    minuteStart: number; minuteUsed: number; hourStart: number; hourUsed: number; dayStart: number; dayUsed: number;
  };
  const counts = new Map<string, { app: string; lastUsedAt: number; windows: Windows }>();
  const strikes = new Map<string, { app: string; history: StoredStrike[] }>();
  let nextId = 0n;
  const iso = (time: number): string => new Date(time).toISOString();
  const keyOf = ({ app, account }: SecurityAccount): string => JSON.stringify([app, account]);
  const historyOf = (of: SecurityAccount): StoredStrike[] => strikes.get(keyOf(of))?.history ?? [];
  const saveHistory = (of: SecurityAccount, history: StoredStrike[]): void => {
    strikes.set(keyOf(of), { app: of.app, history });
  };
  const change = (of: SecurityAccount, next: (strike: StoredStrike, time: string) => StoredStrike): void => {
    const time = now().toISOString();
    saveHistory(of, historyOf(of).map((strike) => next(strike, time)));
  };

  return Object.freeze<SecurityStore>({
    async count({ app, account, action }, { perMinute = Infinity, perHour = Infinity, perDay }, settings) {
      const time = now().getTime();
      const nowAt = iso(time);
      const history = historyOf({ app, account });
      const active = activeSuspension(lastSuspensionStep(history, settings, nowAt), nowAt);
      if (active) return { admitted: false, suspension: { now: nowAt, until: active.until, reasons: structuredClone(active.strike.reasons) } };
      const key = JSON.stringify([app, account, action]);
      const count = { ...(counts.get(key)?.windows ?? {
        minuteStart: time, minuteUsed: 0, hourStart: time, hourUsed: 0, dayStart: time, dayUsed: 0,
      }) };
      if (time >= count.minuteStart + MINUTE) Object.assign(count, { minuteStart: time, minuteUsed: 0 });
      if (time >= count.hourStart + HOUR) Object.assign(count, { hourStart: time, hourUsed: 0 });
      if (time >= count.dayStart + DAY) Object.assign(count, { dayStart: time, dayUsed: 0 });
      if (count.minuteUsed >= perMinute || count.hourUsed >= perHour || count.dayUsed >= perDay) {
        const used = { ...count, now: nowAt, minuteStart: iso(count.minuteStart), hourStart: iso(count.hourStart), dayStart: iso(count.dayStart) };
        return { admitted: false, used };
      }
      counts.set(key, { app, lastUsedAt: time, windows: {
        ...count, minuteUsed: count.minuteUsed + 1, hourUsed: count.hourUsed + 1, dayUsed: count.dayUsed + 1,
      } });
      return { admitted: true, now: nowAt };
    },
    async addStrike(of, { ref, reasons, admissionId, admittedAt }, settings) {
      const at = now().toISOString();
      const admitted = Date.parse(admittedAt);
      if (!Number.isFinite(admitted) || admitted > Date.parse(at)) throw new TypeError('security: invalid admittedAt');
      const history = historyOf(of);
      const last = lastSuspensionStep(history, settings, admittedAt);
      const trace = admitted <= Date.parse(at) - TRACE_RETENTION
        || (last !== undefined && admitted < last.end)
        || history.some((row) => row.admissionId === admissionId);
      const strike: StoredStrike = {
        id: String(++nextId), at, admissionId, admittedAt: iso(admitted), trace,
        ref, reasons: structuredClone(reasons), liftedAt: null, liftedBy: null, cancelledAt: null, cancelledBy: null,
      };
      const previous = history.at(-1);
      history.push(strike);
      if (previous && compareStrikes(previous, strike) > 0) history.sort(compareStrikes);
      saveHistory(of, history);
    },
    strikes: async (of) => ({
      now: now().toISOString(), strikes: structuredClone(historyOf(of)),
    }),
    async readSuspension(of, settings) {
      const nowAt = now().toISOString();
      const history = historyOf(of);
      const last = lastSuspensionStep(history, settings, nowAt);
      if (!last) return { now: nowAt, last: undefined };
      const through = history.reduce((latest, strike) =>
        strike.cancelledAt === null && BigInt(strike.id) > BigInt(latest) ? strike.id : latest, last.strike.id);
      return { now: nowAt, last: { ...last, strike: structuredClone(last.strike), through } };
    },
    async cancel(of, ref, by, settings) {
      const nowAt = now().toISOString();
      const history = historyOf(of);
      if (!history.some((strike) => strike.ref === ref && strike.cancelledAt === null)) return;
      const before = activeSuspension(lastSuspensionStep(history, settings, nowAt), nowAt);
      const cancelled = history.map((strike) =>
        strike.ref === ref && strike.cancelledAt === null ? { ...strike, cancelledAt: nowAt, cancelledBy: by } : strike);
      const mustOpen = !before || before.strike.ref === ref;
      const promoted = mustOpen ? activeSuspension(lastSuspensionStep(cancelled, settings, nowAt), nowAt) : undefined;
      const keptOpen = promoted ? cancelled.map((strike) => (
        compareStrikes(strike, promoted.strike) >= 0 && strike.cancelledAt === null
        && (strike.liftedAt === null || Date.parse(strike.liftedAt) > Date.parse(nowAt))
          ? { ...strike, liftedAt: nowAt, liftedBy: by } : strike
      )) : cancelled;
      saveHistory(of, keptOpen);
    },
    async lift(of, { from, through }, by) {
      change(of, (strike, time) => (compareStrikes(strike, from) >= 0 && BigInt(strike.id) <= BigInt(through)
        && strike.liftedAt === null && strike.cancelledAt === null
        ? { ...strike, liftedAt: time, liftedBy: by } : strike));
    },
    async purge(app, settings) {
      const time = now().getTime();
      let removedCounts = 0;
      for (const [key, usage] of counts) {
        if (usage.app !== app || usage.lastUsedAt > time - 2 * DAY) continue;
        counts.delete(key);
        if (++removedCounts === 1000) break;
      }

      const cutoff = time - TRACE_RETENTION;
      let removedStrikes = 0;
      for (const [key, entry] of strikes) {
        if (entry.app !== app || !entry.history[0] || Date.parse(entry.history[0].at) > cutoff) continue;
        const prefix = entry.history.filter(({ at }) => Date.parse(at) <= cutoff);
        const next = entry.history.find(({ at, trace, cancelledAt }) => Date.parse(at) > cutoff && !trace && cancelledAt === null);
        const keepPrefix = lastSuspensionStep(prefix, settings, next?.at ?? iso(time)) !== undefined;
        entry.history = entry.history.filter((strike) => {
          if (removedStrikes >= 1000 || Date.parse(strike.at) > cutoff) return true;
          if (keepPrefix && !strike.trace && strike.cancelledAt === null) return true;
          removedStrikes += 1;
          return false;
        });
        if (entry.history.length === 0) strikes.delete(key);
        if (removedStrikes === 1000) break;
      }
      return { counts: removedCounts, strikes: removedStrikes };
    },
  });
};
