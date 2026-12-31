import { periods, type Period, type Tool } from './model.js';
import { parseInstant, sample } from './reports.js';
import { SeatError } from './store.js';

export function observation(tool: Tool, args: readonly string[], now: number) {
  if (tool !== 'vibe' && tool !== 'claude') throw new SeatError('Manual readings are for Claude and Vibe');
  const [period, value, time, resetText] = args;
  const measured = time && parseInstant(time);
  if (args.length === 2 && time === undefined && (period === 'denied' || period === 'login-required')) {
    const when = parseInstant(value);
    if (when !== null && when <= now) return { measured: when,
      issue: period === 'denied' ? 'billing-denied' as const : 'login-required' as const };
  }
  const reset = resetText ? parseInstant(resetText) : null;
  if (args.length < 3 || args.length > 4 || !periods[tool].includes(period as Period) ||
      !/^\d{1,3}(?:\.\d+)?$/.test(value) || typeof measured !== 'number' || measured > now ||
      (resetText !== undefined && reset === null)) throw new SeatError('Invalid observation');
  const cell = sample('all', period as Period, Number(value), measured, reset, 'owner');
  if (!cell) throw new SeatError('Invalid observation');
  return { measured, cell };
}
