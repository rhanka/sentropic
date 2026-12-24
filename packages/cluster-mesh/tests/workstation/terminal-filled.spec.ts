import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createStaticTrunkContractProvider as publicCodec } from '../../src/workstation/link/trunk-contract.js';
import { composeScreenPaint } from '../../src/workstation/terminal/screen-shadow.js';
import { observer, reset } from './fixtures/terminal-observer.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function example(above = ['first', 'second', '', 'héllo']) {
  const host = observer();
  const { history, shot, frame } = host;
  history.lines = above;
  history.total = above.length;
  shot.frame = { ...frame, tail: '', normal: ['\x1b[32mnow\x1b[0m\x1b[K', 'here\x1b[K'],
    lineDigest: digest([...above, 'now', 'here'].join('\n')) };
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
  expect(JSON.stringify(p.heard)).not.toContain('lineDigest');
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

it.each(['legacy', 'short', 'wrong text', 'other incarnation', 'skew', 'width', 'height', 'alternate', 'wrap',
  'byte limit', 'line limit', 'partial page', 'unfinished'])('keeps the original loss for %s', async fault => {
  const { page, history, shot } = example(fault === 'byte limit' ? ['a'.repeat(131072), 'b']
    : fault === 'line limit' ? Array(1001).fill('line') : undefined);
  const frame = shot.frame;
  if (fault === 'legacy') shot.frame = { ...frame, lineDigest: undefined };
  if (fault === 'short') { history.lines.shift(); history.total--; }
  if (fault === 'wrong text') history.lines[0] = 'other';
  if (fault === 'other incarnation') history.incarnation = 'other';
  if (fault === 'skew') history.seq--;
  if (fault === 'width') Object.assign(history, { cols: 81 });
  if (fault === 'height') Object.assign(history, { rows: 3 });
  if (fault === 'alternate') shot.frame = { ...frame, alternate: ['alt', 'screen'], normalCursor: { x: 0, y: 0 } };
  if (fault === 'wrap') shot.frame = { ...frame, normalWrapped: [false, true] };
  if (fault === 'partial page') { history.from++; history.total++; }
  if (fault === 'unfinished') shot.frame = { ...frame, tail: '\x1b[' };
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
