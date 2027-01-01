import { describe, expect, it, vi } from 'vitest';
import { parseRollouts } from '../../src/workstation/seat-usage/codex.js';
import { collectNative } from '../../src/workstation/seat-usage/collect.js';
import { parseUsage } from '../../src/workstation/seat-usage/reports.js';

const time = Date.parse('2026-12-31T17:00:00Z');
const gone = (reason: string, command?: string) => ({ issue: 'unavailable', unavailable: { reason, ...(command ? { command } : {}) } });
const event = (used_percent: number, timestamp = new Date(time).toISOString()) => JSON.stringify({
  type: 'event_msg', timestamp, payload: { type: 'token_count', rate_limits: {
    limit_id: 'codex', primary: { used_percent, window_minutes: 10080, resets_at: 1798992000 }, secondary: null,
  } },
});

describe('subscription usage reports', () => {
  it('uses the Codex event time and primary week, ignores a torn final line and refuses replay and conflicts', () => {
    const line = event(36);
    const unknown = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', usage_limits: {} } });
    const tail = `${unknown}\n${line}\n`;
    expect(parseRollouts([tail + event(92)], time, time - 1, 0)).toEqual(parseRollouts([tail], time, time - 1, 0));
    expect(parseRollouts([tail + unknown + '\n'], time, time - 1, 0)).toEqual(gone('not-understood'));
    expect(parseRollouts([tail], time + 2, time - 1, 0)).toMatchObject({
      cells: [{ period: '7d', reading: { usedPct: 36, measured: time, source: 'rollout' } }],
    });
    expect(parseRollouts([tail], time, time + 1, 0)).toEqual(gone('not-understood'));
    expect(parseRollouts([tail], time, time - 1, time)).toEqual({ idle: true });
    expect(parseRollouts([tail], time + 1, time + 1, time)).toEqual({ idle: true });
    expect(parseRollouts([tail, `${event(51)}\n`], time, time - 1, 0)).toEqual(gone('not-understood'));
  });

  const record = (row: unknown) => JSON.stringify(row) + '\n';
  const usage = record({ type: 'token_usage_record', payload: { token_usage: {} } });
  const answer = record({ type: 'response_item', payload: { type: 'message', role: 'assistant' } });
  const complete = record({ type: 'event_msg', payload: { type: 'task_complete' } });
  const count = event(36) + '\n';

  it.each([
    ['unrecognized token count', record({ type: 'event_msg', payload: { type: 'token_count' } })],
    ['second usage record', usage + usage],
    ['completion after a usage record', usage + complete],
    ['completion after an answer', answer + complete],
    ['unknown event with a limit field', record({ type: 'event_msg', payload: { type: 'new_event', rateLimit: {} } })],
    ['unknown row with a usage field', record({ type: 'new_row', nested: { usage: {} } })],
    ['malformed complete line', '{"payload":\n'],
  ])('refuses %s until an understood token count', (_name, lines) => {
    const read = (text: string) => parseRollouts([text], time, time - 1, 0);
    expect(read(lines)).toEqual(gone('not-understood'));
    expect(read(count + lines + '{"unfinished":')).toEqual(gone('not-understood'));
    expect(read(lines + count + usage + '{"unfinished":')).toMatchObject({ cells: [{ reading: { usedPct: 36 } }] });
  });

  it('ignores usage fields on known rows and clears both turn markers at a token count', () => {
    const known = ['response_item', 'world_state', 'compacted', 'session_meta', 'turn_context']
      .map((type) => record({ type, metadata: { fallback_token_limit_override: 100 } }));
    const knownEvents = ['raw_response_completed', 'agent_message', 'user_message', 'item_completed']
      .map((type) => record({ type: 'event_msg', payload: { type, usage: {} } }));
    expect(parseRollouts([[...known, ...knownEvents, usage, count, complete].join('')], time, time - 1, 0))
      .toMatchObject({ cells: [{ reading: { usedPct: 36 } }] });
    expect(parseRollouts([[count, ...known, ...knownEvents, usage].join('')], time, time - 1, 0))
      .toMatchObject({ cells: [{ reading: { usedPct: 36 } }] });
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
    for (const [result, reason] of [[{ failure: 'failed' }, 'failed'], [{ text: 'Unexpected report' }, 'not-understood'],
      [{ text: 'Current week (all models): 92% used · resets unknown' }, 'not-understood']] as const) {
      const once = vi.fn().mockResolvedValueOnce({ text: 'Options:' }).mockResolvedValueOnce(result);
      expect(await collectNative('claude', once, () => time))
        .toEqual(gone(reason, 'claude -p /usage --strict-mcp-config'));
      expect(once.mock.calls).toEqual([[['--help'], 15_000], [['-p', '/usage', '--strict-mcp-config'], 90_000]]);
    }
    const timeout = vi.fn().mockResolvedValueOnce({ text: 'Options:' }).mockResolvedValue({ failure: 'timeout' });
    expect(await collectNative('claude', timeout, () => time))
      .toEqual(gone('timeout', 'claude -p /usage --strict-mcp-config'));
    expect(timeout).toHaveBeenCalledTimes(3);
    expect(await collectNative('claude', vi.fn().mockResolvedValue({ failure: 'failed' }), () => time))
      .toEqual(gone('failed', 'claude --help'));
    const unsupported = vi.fn().mockResolvedValueOnce({ text: '  --no-session-persistence' }).mockResolvedValue({ text: '?' });
    expect(await collectNative('claude', unsupported, () => time))
      .toEqual(gone('not-understood', 'claude -p /usage --strict-mcp-config'));
  });

  it('refuses incomplete agy and Muse reports', () => {
    expect(parseUsage('agy', 'Gemini Models\nWeekly Limit Remaining: 30%\nResets: 2027-01-05T19:30:00Z', time)).toEqual([]);
    expect(parseUsage('muse', 'Weekly: 50% used, resets in 1d', time)).toEqual([]);
  });

  it('reads an untouched agy pool: 100% remaining with an empty reset column', () => {
    const rows = [
      'Gemini Models\tWeekly Limit Remaining\t44%\t2027-01-02T22:23:07Z',
      'Gemini Models\tFive Hour Limit Remaining\t76%\t2027-01-01T04:04:46Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
    ];
    const cells = parseUsage('agy', rows.join('\n'), time);
    expect(cells.map((cell) => [cell.pool, cell.period, cell.reading.usedPct,
      cell.reading.reset === null ? null : new Date(cell.reading.reset).toISOString()])).toEqual([
      ['gemini', '7d', 56, '2027-01-02T22:23:07.000Z'],
      ['gemini', '5h', 24, '2027-01-01T04:04:46.000Z'],
      ['claude-gpt', '7d', 0, null],
      ['claude-gpt', '5h', 0, null],
    ]);
    const refused = [...rows];
    refused[2] = 'Claude and GPT models\tWeekly Limit Remaining\t99%\t';
    expect(parseUsage('agy', refused.join('\n'), time)).toEqual([]);
    for (const reset of ['unknown', 'Resets: 2027-01-05 19:30 UTC']) {
      refused[2] = rows[2] + reset;
      expect(parseUsage('agy', refused.join('\n'), time)).toEqual([]);
    }
  });

  it('reads a Claude Code week with a day piece and no session line', () => {
    const line = 'Current week (all models): 7% used · day 1 of 7 · resets Jan 7, 2027, 5pm (America/Toronto)';
    const text = `${line}\nCurrent week (Fable): 0% used · resets Jan 7, 2027, 5pm (America/Toronto)`;
    expect(parseUsage('claude', text, time)).toMatchObject([
      { period: '7d', reading: { usedPct: 7, reset: Date.parse('2027-01-07T22:00:00Z') } },
    ]);
    const wider = 'Current week (all models): 7% used · day 1 of 7 of the week · resets Jan 7, 2027, 5pm (America/Toronto)';
    expect(parseUsage('claude', wider, time)).toEqual([]);
  });
});
