import { validateTrunkRecord } from '../../src/trunk/records.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createStaticTrunkContractProvider as publicCodec } from '../../src/workstation/link/trunk-contract.js';
import { composeScreenPaint } from '../../src/workstation/terminal/screen-shadow.js';
import { observer, reset } from './fixtures/terminal-observer.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });


function example(above = ['first', 'second', '', 'héllo']) {
  const host = observer();
  const { history, shot, frame } = host;
  history.lines = above;
  history.total = above.length;
  shot.frame = { ...frame, normalWrapped: [false, true] };
  return host;
}

it.each([4, 7])('marks only the reset whose complete replacement covers even an ambiguous cursor %i', async after => {
  const { page, shot, history, client } = example();
  const p = await page(2, 8, after);
  const gap = { fromSeq: Math.min(after + 1, 7), toSeq: 7 };
  expect(p.types()).toEqual(['term.gap', 'term.opened', 'term.out']);
  expect(p.heard[0]).toEqual({ t: 'term.gap', sid: 'session', ...gap, filled: true });
  expect(p.heard[1]).toMatchObject({ gap, latestSeq: 8 });
  expect(p.text()).toBe(reset + history.lines.join('\r\n') + '\r\n\n' + composeScreenPaint(shot.frame));
  expect(client.readOutput).not.toHaveBeenCalled();
  const record = { ...p.heard[0], v: 1, s: 11, ch: 2 };
  for (const codec of [createStaticTrunkContractProvider(), publicCodec()]) {
    expect(codec.decodeFrame(codec.encodeFrame(record))).toMatchObject({ ok: true, record });
    expect(codec.decodeFrame(codec.encodeFrame({ ...record, filled: 'yes' })).ok).toBe(false);
  }
});

it('does not take a filled claim from retained replay', async () => {
  const { client, page, state, chunks } = example();
  client.snapshot.mockRejectedValue(new Error('no screen'));
  const replay = { ...state, state, gap: { fromSeq: 1, toSeq: 3 }, chunks: chunks.slice(3), filled: true };
  client.readOutput.mockResolvedValue(replay);
  const p = await page();
  expect(p.heard[0]).toEqual({ t: 'term.gap', sid: 'session', fromSeq: 1, toSeq: 3 });
});

it('keeps a complete, empty history distinct from a missing reply', async () => {
  const { page, client } = example([]);
  expect((await page(2, 8, 5)).heard[0]).toHaveProperty('filled', true);
  client.readHistory.mockRejectedValue(new Error('unavailable'));
  expect((await page(3, 8, 5)).heard[0]).not.toHaveProperty('filled');
});

it.each(['other incarnation', 'skew', 'width', 'height', 'byte limit', 'partial page', 'wrong total'])('keeps the warning for %s', async fault => {
  const { page, history } = example(fault === 'byte limit' ? ['a'.repeat(131072), 'b'] : undefined);
  if (fault === 'other incarnation') history.incarnation = 'other';
  if (fault === 'skew') history.seq--;
  if (fault === 'width') Object.assign(history, { cols: 81 });
  if (fault === 'height') Object.assign(history, { rows: 3 });
  if (fault === 'partial page') { history.from++; history.total++; }
  if (fault === 'wrong total') history.total++;
  const p = await page(2, 8, 6);
  expect(p.heard[0]).toEqual({ t: 'term.gap', sid: 'session', fromSeq: 7, toSeq: 7 });
  expect(p.heard[1]).toMatchObject({ gap: { fromSeq: 7, toSeq: 7 } });
});

it('never marks an initial open or a current cursor', async () => {
  const { page } = example();
  for (const p of [await page(), await page(3, 8, 8)]) {
    expect(p.heard[0]).toMatchObject({ t: 'term.opened', gap: null });
    expect(p.heard[0]).not.toHaveProperty('filled');
  }
});

it('fills a return with the same last 1000 lines as a fresh open', async () => {
  const { history, page } = example(Array(1000).fill('line'));
  history.from = 400;
  history.total += history.from;
  const fresh = await page();
  const resume = await page(3, 8, 5);
  expect(resume.text()).toEqual(fresh.text());
  expect(resume.heard[0]).toHaveProperty('filled', true);
});

it('accepts only true as the optional gap flag in the closed schema', () => {
  const gap = { v: 1, t: 'term.gap', ch: 2, s: 1, fromSeq: 1, toSeq: 2 };
  expect(validateTrunkRecord({ ...gap, filled: true }).ok).toBe(true);
  expect(validateTrunkRecord({ ...gap, filled: false }).ok).toBe(false);
});

it('restores both buffers on a filled alternate-screen return', async () => {
  const { shot, page } = example();
  shot.frame = { ...shot.frame, normalCursor: { x: 0, y: 1 }, alternate: ['editor', 'status'] };
  const fresh = await page();
  const resume = await page(3, 8, 5);
  expect(resume.text()).toEqual(fresh.text());
  expect(resume.text()).toMatch(/first.*here.*\x1b\[\?1049h.*editor/s);
  expect(resume.heard[0]).toHaveProperty('filled', true);
});
