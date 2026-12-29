import type { SecurityAccount, SecurityStore, Strike } from './contract.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface MemorySecurityStoreOptions {
  readonly now?: () => Date;
}

/** In-memory store, with the same rules as the PostgreSQL one. */
export const createMemorySecurityStore = ({ now = () => new Date() }: MemorySecurityStoreOptions = {}): SecurityStore => {
  const counts = new Map<string, { minuteStart: number; minuteUsed: number; dayStart: number; dayUsed: number }>();
  const strikes = new Map<string, readonly Strike[]>();
  const iso = (time: number): string => new Date(time).toISOString();
  const keyOf = ({ app, account }: SecurityAccount): string => JSON.stringify([app, account]);
  const change = (of: SecurityAccount, next: (strike: Strike, time: string) => Strike): void => {
    const time = now().toISOString();
    strikes.set(keyOf(of), (strikes.get(keyOf(of)) ?? []).map((strike) => next(strike, time)));
  };

  return Object.freeze<SecurityStore>({
    async count({ app, account, action }, { perMinute, perDay }) {
      const time = now().getTime();
      const key = JSON.stringify([app, account, action]);
      const count = { ...(counts.get(key) ?? { minuteStart: time, minuteUsed: 0, dayStart: time, dayUsed: 0 }) };
      if (time >= count.minuteStart + MINUTE) Object.assign(count, { minuteStart: time, minuteUsed: 0 });
      if (time >= count.dayStart + DAY) Object.assign(count, { dayStart: time, dayUsed: 0 });
      if (count.minuteUsed >= perMinute || count.dayUsed >= perDay) {
        return { ...count, now: iso(time), minuteStart: iso(count.minuteStart), dayStart: iso(count.dayStart) };
      }
      counts.set(key, { ...count, minuteUsed: count.minuteUsed + 1, dayUsed: count.dayUsed + 1 });
      return null;
    },
    async addStrike(of, { ref, reasons }) {
      const strike: Strike = { at: now().toISOString(), ref, reasons: structuredClone(reasons), liftedAt: null, cancelledAt: null };
      strikes.set(keyOf(of), [...(strikes.get(keyOf(of)) ?? []), strike]);
    },
    strikes: async (of) => ({ now: now().toISOString(), strikes: structuredClone(strikes.get(keyOf(of)) ?? []) }),
    async cancel(of, ref) {
      change(of, (strike, time) => (strike.ref === ref && strike.cancelledAt === null ? { ...strike, cancelledAt: time } : strike));
    },
    async lift(of, since) {
      change(of, (strike, time) => (strike.at >= since && strike.liftedAt === null && strike.cancelledAt === null
        ? { ...strike, liftedAt: time } : strike));
    },
  });
};
