import type { ActionLimits, Refusal, SecuritySettings, SecurityStore, UsedUp } from './contract.js';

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
  const dayEnd = Date.parse(used.dayStart) + DAY;
  const day = used.dayUsed >= perDay && Date.parse(used.now) < dayEnd;
  return {
    code: 'rate_limited', reasons: [],
    ...wait(day ? dayEnd : Date.parse(used.minuteStart) + MINUTE, used.now),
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

  return Object.freeze<Security>({
    async admit(action, account) {
      const limits = Object.hasOwn(settings.limits, action) ? settings.limits[action] : undefined;
      if (!limits) throw new TypeError(`security: no limit is set for the action ${action}`);
      const used = await store.count({ ...of(account), action }, limits);
      return used ? rateLimited(action, limits, used) : undefined;
    },
  });
};
