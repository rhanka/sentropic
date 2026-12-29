import type { Strike, SuspensionSettings } from './contract.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface Suspension<T extends Strike = Strike> {
  /** 1 for the first suspension. Above the number of steps, only an administrator reopens. */
  readonly step: number;
  /** Null: until an administrator reopens. */
  readonly until: string | null;
  /** The strike that closed the account. */
  readonly strike: T;
}

/**
 * The suspension in force at `now`, computed again from every strike, oldest first. Nothing else is stored.
 * A strike during a suspension is a trace: it neither counts nor makes the suspension longer.
 */
export const suspensionOf = <T extends Strike>(strikes: readonly T[], settings: SuspensionSettings, now: string): Suspension<T> | undefined => {
  let last: { readonly step: number; readonly end: number; readonly strike: T } | undefined;
  for (const strike of strikes) {
    if (strike.cancelledAt !== null) continue;
    const at = Date.parse(strike.at);
    if (last && at < last.end) continue;
    const step = last && at < last.end + settings.rememberHours * HOUR ? last.step + 1 : 1;
    const minutes = settings.stepsMinutes[step - 1];
    const end = minutes === undefined ? Infinity : at + minutes * MINUTE;
    last = { step, strike, end: strike.liftedAt === null ? end : Math.min(end, Date.parse(strike.liftedAt)) };
  }
  if (!last || Date.parse(now) >= last.end) return undefined;
  return { step: last.step, strike: last.strike, until: last.end === Infinity ? null : new Date(last.end).toISOString() };
};
