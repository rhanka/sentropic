import type { ActionLimits, Reason, Refusal, SecuritySettings, SecurityStore, UsedUp } from './contract.js';
import { suspensionOf } from './suspension.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface SecurityOptions {
  /** The name of the application. Its accounts are apart from those of another one. */
  readonly app: string;
  readonly settings: SecuritySettings;
  readonly store: SecurityStore;
}

/** An account is always the key of a person, given by the application. When the store does not answer, each function throws. */
export interface Security {
  /** Counts one use of an action, or refuses and counts nothing. */
  admit(action: string, account: string): Promise<Refusal | undefined>;
  /** The suspension in force, or undefined. Counts nothing. */
  status(account: string): Promise<Refusal | undefined>;
  /** Writes one bad result and answers the suspension in force. Only for an action of the account itself, or a decision of an administrator. */
  strike(account: string, bad: { readonly ref: string; readonly reasons: readonly Reason[] }): Promise<Refusal | undefined>;
  /** A false alarm: the strikes given for `ref` count no more, and the suspension is computed again without them. */
  cancel(account: string, ref: string, by: string): Promise<void>;
  /** Opens the account at once. The step stays remembered. Changes nothing when the account is open. */
  lift(account: string, by: string): Promise<void>;
}

/** A whole second, never before the real end: a call made at the time told is not too early. */
const wait = (end: number, now: string): Pick<Refusal, 'retryAt' | 'retryAfterSeconds'> => {
  const second = Math.ceil(end / 1000);
  return {
    retryAt: new Date(second * 1000).toISOString().replace('.000Z', 'Z'),
    retryAfterSeconds: Math.max(1, Math.ceil(second - Date.parse(now) / 1000)),
  };
};

const rateLimited = (action: string, { perMinute, perDay }: ActionLimits, used: UsedUp): Refusal => {
  const now = Date.parse(used.now);
  const minuteEnd = Date.parse(used.minuteStart) + MINUTE;
  const dayEnd = Date.parse(used.dayStart) + DAY;
  const minuteFull = used.minuteUsed >= perMinute && now < minuteEnd;
  const day = used.dayUsed >= perDay && now < dayEnd && (!minuteFull || dayEnd >= minuteEnd);
  return {
    code: 'rate_limited', reasons: [],
    ...wait(day ? dayEnd : minuteEnd, used.now),
    limit: day ? { action, uses: perDay, per: 'day' } : { action, uses: perMinute, per: 'minute' },
  };
};

const required = (value: string, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`security: ${name} is required`);
  return value;
};

export const createSecurity = ({ app, settings, store }: SecurityOptions): Security => {
  required(app, 'app');
  const of = (account: string) => ({ app, account: required(account, 'account') });
  const look = async (account: string) => {
    const { now, strikes } = await store.strikes(of(account));
    return { now, strikes, suspension: suspensionOf(strikes, settings.suspension, now) };
  };
  const status = async (account: string): Promise<Refusal | undefined> => {
    const { now, suspension } = await look(account);
    if (!suspension) return undefined;
    const reasons = [...suspension.strike.reasons];
    if (suspension.until === null) return { code: 'administrator_required', reasons, retryAt: null, retryAfterSeconds: null };
    return { code: 'suspended', reasons, ...wait(Date.parse(suspension.until), now) };
  };

  return Object.freeze<Security>({
    async admit(action, account) {
      const limits = Object.hasOwn(settings.limits, action) ? settings.limits[action] : undefined;
      if (!limits) throw new TypeError(`security: no limit is set for the action ${action}`);
      const used = await store.count({ ...of(account), action }, limits);
      return used ? rateLimited(action, limits, used) : undefined;
    },
    status,
    async strike(account, bad) {
      await store.addStrike(of(account), { ref: required(bad.ref, 'ref'), reasons: bad.reasons });
      return status(account);
    },
    cancel: async (account, ref, by) => store.cancel(of(account), required(ref, 'ref'), required(by, 'by')),
    async lift(account, by) {
      required(by, 'by');
      const { strikes, suspension } = await look(account);
      if (!suspension) return;
      const through = strikes.reduce((last, strike) => BigInt(strike.id) > BigInt(last) ? strike.id : last, suspension.strike.id);
      await store.lift(of(account), { from: suspension.strike, through }, by);
    },
  });
};
