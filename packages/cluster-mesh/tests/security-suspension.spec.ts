import { describe, expect, it } from 'vitest';
import type { Strike } from '../src/security/contract.js';
import { suspensionOf } from '../src/security/suspension.js';

const settings = { stepsMinutes: [5, 15, 60, 240, 1440], rememberHours: 24 };
/** `30 14:00` is the 30th of December 2026 at 14:00 UTC. */
const time = (text: string): string => new Date(`2026-12-${text.replace(' ', 'T')}Z`).toISOString();
const bad = (at: string, change: { lifted?: string; cancelled?: string } = {}): Strike => ({
  at: time(at), admittedAt: time(at), trace: false, ref: at, reasons: [{ code: 'collects' }],
  liftedAt: change.lifted ? time(change.lifted) : null, cancelledAt: change.cancelled ? time(change.cancelled) : null,
});
const closed = (strikes: readonly Strike[], now: string) => {
  const found = suspensionOf(strikes, settings, time(now));
  return found && { step: found.step, until: found.until, ref: found.strike.ref };
};

describe('suspension of an account', () => {
  it('is open without a strike', () => {
    expect(closed([], '29 10:00')).toBeUndefined();
  });

  it('closes 5 minutes, then 15 the same day, then an hour the next day', () => {
    const strikes = [bad('29 10:00')];
    expect(closed(strikes, '29 10:04:59')).toEqual({ step: 1, until: time('29 10:05'), ref: '29 10:00' });
    expect(closed(strikes, '29 10:05')).toBeUndefined();
    strikes.push(bad('29 15:00'));
    expect(closed(strikes, '29 15:00')).toEqual({ step: 2, until: time('29 15:15'), ref: '29 15:00' });
    strikes.push(bad('30 14:00'));
    expect(closed(strikes, '30 14:59')).toEqual({ step: 3, until: time('30 15:00'), ref: '30 14:00' });
  });

  it('counts two bad versions in the same second as one step, and never makes a suspension longer', () => {
    const strikes = [bad('29 10:00'), bad('29 10:00'), bad('29 10:00:01'), bad('29 10:04')];
    expect(closed(strikes, '29 10:04')).toEqual({ step: 1, until: time('29 10:05'), ref: '29 10:00' });
    expect(closed(strikes, '29 10:05')).toBeUndefined();
    expect(closed([...strikes, bad('29 11:00')], '29 11:00')?.step).toBe(2);
  });

  it('forgets the step 24 hours after the end of the last suspension', () => {
    expect(closed([bad('29 10:00'), bad('30 10:04:59')], '30 10:04:59')?.step).toBe(2);
    expect(closed([bad('29 10:00'), bad('30 10:05')], '30 10:05')?.step).toBe(1);
  });

  const five = [bad('20 10:00'), bad('20 11:00'), bad('20 12:00'), bad('20 14:00'), bad('20 19:00')];

  it('waits for an administrator after the last step', () => {
    expect(closed(five, '21 18:59')).toEqual({ step: 5, until: time('21 19:00'), ref: '20 19:00' });
    const sixth = [...five, bad('21 20:00')];
    expect(closed(sixth, '31 23:59')).toEqual({ step: 6, until: null, ref: '21 20:00' });
  });

  it('opens at once when lifted, and remembers the step for 24 hours', () => {
    const lifted = [...five, bad('21 20:00', { lifted: '23 09:00' })];
    expect(closed(lifted, '23 08:59')?.until).toBe(time('23 09:00'));
    expect(closed(lifted, '23 09:00')).toBeUndefined();
    expect(closed([...lifted, bad('24 08:59')], '24 08:59')).toEqual({ step: 7, until: null, ref: '24 08:59' });
    expect(closed([...lifted, bad('24 09:00')], '24 09:00')?.step).toBe(1);
  });

  it('computes again without a cancelled strike', () => {
    const strikes = [bad('29 10:00', { cancelled: '29 16:00' }), bad('29 10:03'), bad('29 15:00')];
    expect(closed(strikes.slice(0, 2), '29 10:04')).toEqual({ step: 1, until: time('29 10:08'), ref: '29 10:03' });
    expect(closed(strikes, '29 15:14')?.step).toBe(2);
    expect(closed([strikes[0]!], '29 10:01')).toBeUndefined();
  });

  it('never makes a suspension longer by lifting it late', () => {
    expect(closed([bad('29 10:00', { lifted: '29 12:00' })], '29 10:06')).toBeUndefined();
  });
});
