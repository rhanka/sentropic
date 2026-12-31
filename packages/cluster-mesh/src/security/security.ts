import type {
  ActionLimits, AdmissionResult, Permit, ProtectionUnavailable, PurgeResult, Reason, Refusal,
  SecurityAccount, SecuritySettings, SecurityState, SecurityStore, UsedUp,
} from './contract.js';
import { isSecurityKey } from './keys.js';
import { assertResolvedSecuritySettings } from './settings.js';
import { activeSuspension } from './suspension.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface SecurityOptions {
  /** The name of the application. Its accounts are apart from those of another one. */
  readonly app: string;
  readonly settings: SecuritySettings;
  readonly store: SecurityStore;
}

const unavailable = (): ProtectionUnavailable => ({ code: 'protection_unavailable', reasons: [], retryAt: null, retryAfterSeconds: 5 });

/** A maintenance or administrator operation could not reach the store. */
export class SecurityUnavailableError extends Error {
  readonly refusal = unavailable();

  constructor(cause: unknown) {
    super('security: protection unavailable', { cause });
    this.name = 'SecurityUnavailableError';
  }
}

const mutate = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (cause) {
    throw new SecurityUnavailableError(cause);
  }
};

/** An account is always the key of a person, given by the application. */
export interface Security {
  /** Counts one use of an action, or refuses and counts nothing. */
  admit(action: string, account: string): Promise<AdmissionResult>;
  /** The suspension in force or a refusal when protection is unavailable. Counts nothing. */
  status(account: string): Promise<Refusal | undefined>;
  /** The suspension in force and what the next counting strike would trigger. Counts nothing. */
  state(account: string): Promise<SecurityState>;
  /** Writes a report for a permit retained by the host and answers the suspension in force. */
  strike(permit: Permit, bad: { readonly ref: string; readonly reasons: readonly Reason[] }): Promise<Refusal | undefined>;
  /** Cancels the reports for this ref and reopens the account if this ref caused the closure. */
  cancel(account: string, ref: string, by: string): Promise<void>;
  /** Opens the account at once. The step stays remembered. Changes nothing when the account is open. */
  lift(account: string, by: string): Promise<void>;
  /** The host calls this periodically to remove expired data. */
  purge(): Promise<PurgeResult>;
}

/** A whole second, never before the real end: a call made at the time told is not too early. */
const wait = (end: number, now: string): Pick<Refusal, 'retryAt' | 'retryAfterSeconds'> => {
  const second = Math.ceil(end / 1000);
  return {
    retryAt: new Date(second * 1000).toISOString().replace('.000Z', 'Z'),
    retryAfterSeconds: Math.max(1, Math.ceil(second - Date.parse(now) / 1000)),
  };
};

const rateLimited = (action: string, limits: ActionLimits, used: UsedUp): Refusal => {
  const now = Date.parse(used.now);
  const windows = [
    { per: 'day', uses: limits.perDay, used: used.dayUsed, end: Date.parse(used.dayStart) + DAY },
    { per: 'hour', uses: limits.perHour, used: used.hourUsed, end: Date.parse(used.hourStart) + HOUR },
    { per: 'minute', uses: limits.perMinute, used: used.minuteUsed, end: Date.parse(used.minuteStart) + MINUTE },
  ] as const;
  let latest: { end: number; limit: NonNullable<Refusal['limit']> } | undefined;
  for (const window of windows) {
    if (window.uses !== undefined && window.used >= window.uses && window.end > (latest?.end ?? now)) {
      latest = { end: window.end, limit: { action, uses: window.uses, per: window.per } };
    }
  }
  if (!latest) throw new Error('security: quota refusal has no full window');
  return { code: 'rate_limited', reasons: [], ...wait(latest.end, used.now), limit: latest.limit };
};

const suspended = (now: string, until: string | null, why: readonly Reason[]): Refusal => {
  const reasons = [...why];
  return until === null
    ? { code: 'administrator_required', reasons, retryAt: null, retryAfterSeconds: null }
    : { code: 'suspended', reasons, ...wait(Date.parse(until), now) };
};

const required = (value: string, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`security: ${name} is required`);
  return value;
};

const key = (value: string, name: string): string => {
  if (!isSecurityKey(value)) throw new TypeError(`security: ${name} must be an opaque key of 1 to 128 characters`);
  return value;
};

export const createSecurity = ({ app, settings, store }: SecurityOptions): Security => {
  key(app, 'app');
  assertResolvedSecuritySettings(settings);
  const of = (account: string) => ({ app, account: key(account, 'account') });
  const look = (target: SecurityAccount) => store.readSuspension(target, settings.suspension);
  const state = async (account: string): Promise<SecurityState> => {
    const snapshot = await look(of(account)).catch(unavailable);
    if ('code' in snapshot) return { suspension: snapshot, next: undefined };
    const { now, last } = snapshot;
    const minutes = settings.suspension.stepsMinutes[last?.step ?? 0];
    const next = minutes === undefined ? { administrator: true as const } : { minutes };
    const suspension = activeSuspension(last, now);
    if (!suspension) return { suspension: undefined, next };
    return { suspension: suspended(now, suspension.until, suspension.strike.reasons), next };
  };
  const status = async (account: string): Promise<Refusal | undefined> => (await state(account)).suspension;

  return Object.freeze<Security>({
    async admit(action, account) {
      key(action, 'action');
      const limits = Object.hasOwn(settings.limits, action) ? settings.limits[action] : undefined;
      if (!limits) throw new TypeError(`security: no limit is set for the action ${action}`);
      const use = { ...of(account), action };
      const result = await store.count(use, limits, settings.suspension).catch(unavailable);
      if ('code' in result) return { ok: false, refusal: result };
      if (result.admitted) return { ok: true, permit: { ...use, id: crypto.randomUUID(), admittedAt: result.now } };
      if ('used' in result) return { ok: false, refusal: rateLimited(action, limits, result.used) };
      const { now, until, reasons } = result.suspension;
      return { ok: false, refusal: suspended(now, until, reasons) };
    },
    status,
    state,
    async strike(permit, bad) {
      if (permit.app !== app) throw new TypeError('security: permit belongs to another app');
      key(permit.action, 'permit.action');
      const { account, id, admittedAt } = permit;
      if (!Number.isFinite(Date.parse(admittedAt))) throw new TypeError('security: invalid permit.admittedAt');
      const failure = await store.addStrike(of(account), {
        ref: required(bad.ref, 'ref'), reasons: bad.reasons, admissionId: required(id, 'permit.id'), admittedAt,
      }, settings.suspension).catch(unavailable);
      return failure ?? status(account);
    },
    async cancel(account, ref, by) {
      const target = of(account);
      required(ref, 'ref');
      required(by, 'by');
      await mutate(() => store.cancel(target, ref, by, settings.suspension));
    },
    async lift(account, by) {
      const target = of(account);
      required(by, 'by');
      await mutate(async () => {
        const { now, last } = await look(target);
        if (last && Date.parse(now) < last.end) {
          await store.lift(target, { from: last.strike, through: last.through }, by);
        }
      });
    },
    purge: () => mutate(() => store.purge(app, settings.suspension)),
  });
};
