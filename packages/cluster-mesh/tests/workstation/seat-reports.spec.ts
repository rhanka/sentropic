import { describe, expect, it, vi } from 'vitest';
import { parseRollouts } from '../../src/workstation/seat-usage/codex.js';
import { collectNative } from '../../src/workstation/seat-usage/collect.js';
import { parseUsage } from '../../src/workstation/seat-usage/reports.js';

const time = Date.parse('2026-12-31T17:00:00Z');
const event = (used_percent: number, timestamp = new Date(time).toISOString()) => JSON.stringify({
  type: 'event_msg', timestamp, payload: { type: 'token_count', rate_limits: {
    limit_id: 'codex', primary: { used_percent, window_minutes: 10080, resets_at: 1798992000 }, secondary: null,
  } },
});

describe('subscription usage reports', () => {
  it('uses the Codex event time and primary week, ignoring torn tails and refusing replay and conflicts', () => {
    const line = event(36);
    const tail = `invalid\n${line}\n${event(92, new Date(time + 1).toISOString())}`;
    expect(parseRollouts([tail], time + 2, time - 1, 0)).toMatchObject({
      cells: [{ period: '7d', reading: { usedPct: 36, measured: time, source: 'rollout' } }],
    });
    expect(parseRollouts([tail], time, time + 1, 0)).toEqual({ issue: 'unavailable' });
    expect(parseRollouts([tail], time, time - 1, time)).toEqual({ idle: true });
    expect(parseRollouts([tail], time + 1, time + 1, time)).toEqual({ idle: true });
    expect(parseRollouts([tail, `${event(51)}\n`], time, time - 1, 0)).toEqual({ issue: 'unavailable' });
  });

  it('inverts agy remaining once and keeps the pools and resets independent', () => {
    const text = `Gemini Models
Weekly Limit Remaining: 30.5%
Resets: 2027-01-05T19:30:00Z
Five Hour Limit Remaining: 100%
Resets: 2026-12-31T19:30:00Z
Claude and GPT models
Weekly Limit Remaining: 0%
Resets: 2027-01-06T21:00:00Z
Five Hour Limit Remaining: 42%
Resets: 2026-12-31T21:00:00Z`;
    expect(parseUsage('agy', text, time).map((cell) =>
      [cell.pool, cell.period, cell.reading.usedPct, new Date(cell.reading.reset!).toISOString()])).toEqual([
      ['gemini', '7d', 69.5, '2027-01-05T19:30:00.000Z'], ['gemini', '5h', 0, '2026-12-31T19:30:00.000Z'],
      ['claude-gpt', '7d', 100, '2027-01-06T21:00:00.000Z'], ['claude-gpt', '5h', 58, '2026-12-31T21:00:00.000Z'],
    ]);
  });

  it('anchors Muse countdowns and leaves the short period duration unspecified', () => {
    expect(parseUsage('muse', 'Tier: subscription\nWindow: 55% used, resets in 2h 15m\nWeekly: 49% used, resets in 3d 2h', time))
      .toMatchObject([{ period: 'window', reading: { rounding: 60_000, reset: null } },
        { period: '7d', reading: { usedPct: 49, hint: '3d 2h', rounding: 3_600_000, reset: null } }]);
  });

  it('requires an unambiguous instant for a Claude reset in a named zone', () => {
    const asOf = Date.parse('2026-10-31T17:00:00Z');
    const prefix = 'Current week (all models): 49% used · resets ';
    expect(parseUsage('claude', prefix + 'Jan 4, 2027 at 1:30pm (America/Toronto)', asOf)[0].reading.reset)
      .toBe(Date.parse('2027-01-04T18:30:00Z'));
    expect(parseUsage('claude', prefix + 'Nov 1, 2026 at 1:30am (America/Toronto)', asOf)[0].reading.reset).toBeNull();
  });

  it('uses only the exact Claude command and retries only a timeout, once', async () => {
    const run = vi.fn().mockResolvedValueOnce({ text: 'Options:\n  --no-session-persistence   Do not save the session' })
      .mockResolvedValueOnce({ failure: 'timeout' })
      .mockResolvedValueOnce({ text: 'Current week (all models): 92% used · resets Jan 4 at 1:30pm' });
    expect(await collectNative('claude', run, () => time)).toMatchObject({
      cells: [{ period: '7d', reading: { usedPct: 92, reset: null, hint: 'Jan 4 1:30PM' } }],
    });
    const expected = [['-p', '/usage', '--strict-mcp-config', '--no-session-persistence'], 90_000];
    expect(run.mock.calls).toEqual([[['--help'], 15_000], expected, expected]);
    for (const result of [{ failure: 'failed' }, { text: 'Unexpected report' },
      { text: 'Current week (all models): 92% used · resets unknown' }]) {
      const once = vi.fn().mockResolvedValueOnce({ text: 'Options:' }).mockResolvedValueOnce(result);
      expect(await collectNative('claude', once, () => time)).toEqual({ issue: 'unavailable' });
      expect(once.mock.calls).toEqual([[['--help'], 15_000], [['-p', '/usage', '--strict-mcp-config'], 90_000]]);
    }
    const timeout = vi.fn().mockResolvedValueOnce({ text: 'Options:' }).mockResolvedValue({ failure: 'timeout' });
    expect(await collectNative('claude', timeout, () => time)).toEqual({ issue: 'unavailable' });
    expect(timeout).toHaveBeenCalledTimes(3);
  });

  it('refuses incomplete agy and Muse reports', () => {
    expect(parseUsage('agy', 'Gemini Models\nWeekly Limit Remaining: 30%\nResets: 2027-01-05T19:30:00Z', time)).toEqual([]);
    expect(parseUsage('muse', 'Weekly: 50% used, resets in 1d', time)).toEqual([]);
  });
});
