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
    await expect(h.run()).resolves.toBe(0);
    expect(h.writes).toEqual([{ waiting: 2, latest: LATEST }]);
    expect(h.asked).toEqual([0, 0, LATEST, LATEST]);
    expect(h.delays).toEqual([15_000, 15_000]);
    expect(h.contacts).toEqual(['ok']);
  });

  it('raises stored at a stopped answer, writes nothing, then delivers after resume', async () => {
    const h = harness([ok(0, 0, EARLIER, 'stopped'), ok(1, LATEST, EARLIER), ok(1, LATEST, LATEST)], { abortAtAsk: 3 });
    await expect(h.run()).resolves.toBe(0);
    expect(h.asked).toEqual([0, EARLIER, LATEST]);
    expect(h.writes).toEqual([{ waiting: 1, latest: LATEST }]);
    expect(h.delays).toEqual([15_000]);
  });

  it('writes nothing when the answer already carries the newest change as stored', async () => {
    const h = harness([ok(2, LATEST, LATEST)], { abortAtAsk: 2 });
    await expect(h.run()).resolves.toBe(0);
    expect(h.writes).toEqual([]);
    expect(h.asked).toEqual([0, LATEST]);
  });

  it('never repeats within a run even when the server forgets stored', async () => {
    const h = harness([ok(1, LATEST, 0), ok(1, LATEST, 0)], { abortAtAsk: 3 });
    await expect(h.run()).resolves.toBe(0);
    expect(h.writes).toEqual([{ waiting: 1, latest: LATEST }]);
    expect(h.asked).toEqual([0, LATEST, LATEST]);
  });

  it('ends at once with --once: at the receipt, when it is refused, or after three tries', async () => {
    const atReceipt = harness([ok(1, LATEST, 0), ok(1, LATEST, LATEST)], { once: true });
    await expect(atReceipt.run()).resolves.toBe(0);
    expect(atReceipt.asked).toEqual([0, LATEST]);
    expect(atReceipt.delays).toEqual([]);
    expect(atReceipt.notices).toEqual([{ waiting: 1, latest: LATEST }]);
    const refused = harness([ok(1, LATEST, 0), UNKNOWN], { once: true });
    await expect(refused.run()).resolves.toBe(0);
    expect(refused.writes).toHaveLength(1);
    const failing = harness([ok(1, LATEST, 0), PASSING, PASSING, PASSING], { once: true });
    await expect(failing.run()).resolves.toBe(0);
    expect(failing.asked).toEqual([0, LATEST, LATEST, LATEST]);
    expect(failing.delays).toEqual([15_000, 30_000]);
  });

  it('ends with code 0 when stopped during a question, without writing', async () => {
    const h = harness([ok(1, LATEST, 0)], { abortAtAsk: 1 });
    await expect(h.run()).resolves.toBe(0);
    expect(h.writes).toEqual([]);
    expect(h.delays).toEqual([]);
  });
});
