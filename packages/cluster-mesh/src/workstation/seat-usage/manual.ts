import { periods, pools, type Period, type Pool, type Tool } from './model.js';
import { parseInstant, sample } from './reports.js';
import { SeatError } from './store.js';

export function observation(tool: Tool, args: readonly string[], now: number) {
  const [window, value, time, resetText] = args;
  const measured = time && parseInstant(time);
  if (args.length === 2 && (window === 'denied' || window === 'login-required')) {
    const when = parseInstant(value);
    if (when !== null && when <= now) return { measured: when,
      issue: window === 'denied' ? 'billing-denied' as const : 'login-required' as const };
  }
  const [pool, period, extra] = tool === 'agy' ? window?.split('/') ?? [] : ['all', window];
  const reset = resetText ? parseInstant(resetText) : null;
  if (args.length < 3 || args.length > 4 || extra !== undefined || !pools(tool).includes(pool as Pool) ||
      !periods[tool].includes(period as Period) ||
      !/^\d{1,3}(?:\.\d+)?$/.test(value) || typeof measured !== 'number' || measured > now ||
      (resetText !== undefined && reset === null)) throw new SeatError('Invalid observation');
  const cell = sample(pool as Pool, period as Period, Number(value), measured, reset, 'owner');
  if (!cell) throw new SeatError('Invalid observation');
  return { measured, cell };
}
