import { describe, expect, it } from 'vitest';
import { runFollow, type FollowNotice } from '../../src/workstation/pages-follow/follow.js';
import type { FollowAnswer } from '../../src/workstation/pages-follow/question.js';

const LATEST = 1798459200000;
const EARLIER = 1798459140000;
const ok = (waiting: number, latest: number, stored: number, state: 'on' | 'stopped' = 'on'): FollowAnswer =>
  ({ kind: 'ok', state, waiting, latest, stored });
const PASSING: FollowAnswer = { kind: 'passing' };
const BAD_TIME: FollowAnswer = { kind: 'bad_time' };
const UNKNOWN: FollowAnswer = { kind: 'unknown' };

function harness(answers: readonly FollowAnswer[], opts: { once?: boolean; failWrites?: number; abortAtAsk?: number } = {}) {
  let time = 1_700_000_000_000;
  const asked: number[] = [];
  const delays: number[] = [];
  const writes: FollowNotice[] = [];
  const notices: FollowNotice[] = [];
  const contacts: string[] = [];
  let attempts = 0;
  let failuresLeft = opts.failWrites ?? 0;
  const controller = new AbortController();
  const run = () => runFollow({
    now: () => time,
    wait: async (ms) => { delays.push(ms); time += ms; },
    ask: async (stored) => {
      asked.push(stored);
      if (opts.abortAtAsk === asked.length) controller.abort();
      return answers[Math.min(asked.length - 1, answers.length - 1)]!;
    },
    write: (notice) => {
      attempts++;
      if (failuresLeft > 0) { failuresLeft--; throw new Error('disk full'); }
      writes.push(notice);
    },
    signal: controller.signal,
    once: opts.once,
    onNotice: (notice) => { notices.push(notice); },
    onFirstContact: (answer) => { contacts.push(answer.kind); }
  });
  return { run, asked, delays, writes, notices, contacts, attempts: () => attempts };
}

describe('the follow loop: stored, writes and the receipt', () => {
  it('writes once, raises stored to the newest change and asks the receipt at once', async () => {
    const h = harness([ok(0, 0, 0), ok(2, LATEST, 0), ok(2, LATEST, LATEST), ok(0, 0, LATEST)], { abortAtAsk: 4 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.writes).toEqual([{ waiting: 2, latest: LATEST }]);
    expect(h.asked).toEqual([0, 0, LATEST, LATEST]);
    expect(h.delays).toEqual([15_000, 15_000]);
    expect(h.contacts).toEqual(['ok']);
  });

  it('raises stored at a stopped answer, writes nothing, then delivers after resume', async () => {
    const h = harness([ok(0, 0, EARLIER, 'stopped'), ok(1, LATEST, EARLIER), ok(1, LATEST, LATEST)], { abortAtAsk: 3 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.asked).toEqual([0, EARLIER, LATEST]);
    expect(h.writes).toEqual([{ waiting: 1, latest: LATEST }]);
    expect(h.delays).toEqual([15_000]);
  });

  it('writes nothing when the answer already carries the newest change as stored', async () => {
    const h = harness([ok(2, LATEST, LATEST)], { abortAtAsk: 2 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.writes).toEqual([]);
    expect(h.asked).toEqual([0, LATEST]);
  });

  it('never repeats within a run even when the server forgets stored', async () => {
    const h = harness([ok(1, LATEST, 0), ok(1, LATEST, 0)], { abortAtAsk: 3 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.writes).toEqual([{ waiting: 1, latest: LATEST }]);
    expect(h.asked).toEqual([0, LATEST, LATEST]);
  });

  it('ends at once with --once: at the receipt, when it is refused, or after three tries', async () => {
    const atReceipt = harness([ok(1, LATEST, 0), ok(1, LATEST, LATEST)], { once: true });
    await expect(atReceipt.run()).resolves.toEqual({ code: 0, reason: 'receipt' });
    expect(atReceipt.asked).toEqual([0, LATEST]);
    expect(atReceipt.delays).toEqual([]);
    expect(atReceipt.notices).toEqual([{ waiting: 1, latest: LATEST }]);
    const refused = harness([ok(1, LATEST, 0), UNKNOWN], { once: true });
    await expect(refused.run()).resolves.toEqual({ code: 0, reason: 'receipt-refused' });
    expect(refused.writes).toHaveLength(1);
    const failing = harness([ok(1, LATEST, 0), PASSING, PASSING, PASSING], { once: true });
    await expect(failing.run()).resolves.toEqual({ code: 0, reason: 'receipt-failed' });
    expect(failing.asked).toEqual([0, LATEST, LATEST, LATEST]);
    expect(failing.delays).toEqual([15_000, 30_000]);
  });

  it('ends with code 0 when stopped during a question, without writing', async () => {
    const h = harness([ok(1, LATEST, 0)], { abortAtAsk: 1 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.writes).toEqual([]);
    expect(h.delays).toEqual([]);
  });

  it('refuses to start after three passing failures: tries at 0, 15 and 30 s', async () => {
    const h = harness([PASSING]);
    await expect(h.run()).resolves.toEqual({ code: 1, reason: 'start-failed' });
    expect(h.asked).toEqual([0, 0, 0]);
    expect(h.delays).toEqual([15_000, 30_000]);
    expect(h.contacts).toEqual([]);
  });

  it('waits 15 s, 30 s, then 60 s after a first answer, and resets on any other answer', async () => {
    const h = harness([ok(0, 0, 0), PASSING, PASSING, PASSING, ok(0, 0, 0)], { abortAtAsk: 5 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.delays).toEqual([15_000, 15_000, 30_000, 60_000]);
    const reset = harness([ok(0, 0, 0), PASSING, PASSING, ok(0, 0, 0), PASSING], { abortAtAsk: 6 });
    await expect(reset.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(reset.delays).toEqual([15_000, 15_000, 30_000, 15_000, 15_000]);
  });

  it('does not end after three passing failures once follow_unknown was answered', async () => {
    const h = harness([UNKNOWN, PASSING, PASSING, PASSING, ok(0, 0, 0)], { abortAtAsk: 5 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.contacts).toEqual(['unknown']);
    expect(h.delays).toEqual([15_000, 15_000, 30_000, 60_000]);
  });

  it('asks the receipt at once without --once, then follows the ordinary rules', async () => {
    const refused = harness([ok(1, LATEST, 0), UNKNOWN]);
    await expect(refused.run()).resolves.toEqual({ code: 1, reason: 'ended' });
    expect(refused.asked).toEqual([0, LATEST]);
    expect(refused.delays).toEqual([]);
    expect(refused.writes).toEqual([{ waiting: 1, latest: LATEST }]);
    const failing = harness([ok(1, LATEST, 0), PASSING, PASSING, PASSING, ok(0, 0, LATEST)], { abortAtAsk: 5 });
    await expect(failing.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(failing.asked).toEqual([0, LATEST, LATEST, LATEST, LATEST]);
    expect(failing.delays).toEqual([15_000, 30_000, 15_000]);
  });

  it('asks follow_unknown again every 15 s until the first 200, then goes on', async () => {
    const h = harness([UNKNOWN, UNKNOWN, ok(0, 0, 0)], { abortAtAsk: 4 });
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(h.contacts).toEqual(['unknown']);
    expect(h.delays).toEqual([15_000, 15_000, 15_000]);
  });

  it('ends with code 1 after 10 minutes without any 200', async () => {
    const h = harness([UNKNOWN]);
    await expect(h.run()).resolves.toEqual({ code: 1, reason: 'no-answer' });
    expect(h.asked).toHaveLength(40);
    expect(h.delays).toHaveLength(40);
    expect(h.delays.reduce((sum, ms) => sum + ms, 0)).toBe(600_000);
  });

  it('ends at once with code 1 on follow_unknown after a 200 of the same run', async () => {
    const h = harness([ok(0, 0, 0), UNKNOWN]);
    await expect(h.run()).resolves.toEqual({ code: 1, reason: 'ended' });
    expect(h.delays).toEqual([15_000]);
  });

  it('ends at once with code 1 on an invalid question, a bad signature or a wrong site', async () => {
    for (const kind of ['invalid_request', 'bad_signature', 'wrong_site'] as const) {
      const h = harness([{ kind }]);
      await expect(h.run()).resolves.toEqual({ code: 1, reason: kind });
      expect(h.delays).toEqual([]);
    }
  });

  it('ends on the third bad_time in a row, and a 200 resets the count', async () => {
    const h = harness([BAD_TIME]);
    await expect(h.run()).resolves.toEqual({ code: 1, reason: 'bad-time' });
    expect(h.delays).toEqual([15_000, 15_000]);
    const reset = harness([BAD_TIME, BAD_TIME, ok(0, 0, 0)], { abortAtAsk: 4 });
    await expect(reset.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
  });

  it('ends on the fourth failed write in a row; a successful write resets the count', async () => {
    const h = harness([ok(1, LATEST, 0)], { failWrites: 99 });
    await expect(h.run()).resolves.toEqual({ code: 1, reason: 'write-failed' });
    expect(h.attempts()).toBe(4);
    expect(h.delays).toEqual([15_000, 15_000, 15_000]);
    const reset = harness([ok(1, LATEST, 0), ok(1, LATEST, 0), ok(1, LATEST, 0), ok(1, LATEST, LATEST)], { failWrites: 2, abortAtAsk: 4 });
    await expect(reset.run()).resolves.toEqual({ code: 0, reason: 'stopped' });
    expect(reset.attempts()).toBe(3);
    expect(reset.writes).toEqual([{ waiting: 1, latest: LATEST }]);
  });

  it('ends by itself after 110 minutes, but never between a message and its receipt', async () => {
    const h = harness([ok(0, 0, 0)]);
    await expect(h.run()).resolves.toEqual({ code: 0, reason: 'lifetime' });
    expect(h.asked).toHaveLength(440);
    expect(h.delays.reduce((sum, ms) => sum + ms, 0)).toBe(6_600_000);
    const crossing = harness(
      [...Array.from({ length: 439 }, () => ok(0, 0, 0)), ok(1, LATEST, 0), PASSING, ok(1, LATEST, LATEST)],
      { once: true });
    await expect(crossing.run()).resolves.toEqual({ code: 0, reason: 'receipt' });
    expect(crossing.asked).toHaveLength(442);
    expect(crossing.writes).toEqual([{ waiting: 1, latest: LATEST }]);
  });
});
