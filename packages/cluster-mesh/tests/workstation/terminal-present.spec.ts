import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectJoinedCatalogueRow } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { composeScreenPaint } from '../../src/workstation/terminal/screen-shadow.js';
import { observer, reset, segment, tick } from './fixtures/terminal-observer.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it('opens a 4 MiB session at K without a gap and sends exactly K+1 after the resize', async () => {
  const { page, chunks, client, state, shot, frame } = observer();
  for (const chunk of chunks) chunk.data = 'x'.repeat(512 * 1024);
  client.snapshot.mockImplementation(async () => {
    // The host samples state after the screen. The tail of the paint and the live suffix form one CSI.
    chunks.push({ seq: 9, data: '32mLIVE' });
    Object.assign(state, { cols: 100, rows: 4, latestSeq: 9 });
    return { ...shot, latestSeq: 9, state };
  });
  const p = await page();
  expect(p.types()).toEqual(['term.opened', 'term.out']);
  expect(p.heard[0]).toMatchObject({ latestSeq: 8, size: { cols: 80, rows: 2 }, gap: null });
  expect(p.out()[0]).toMatchObject({ firstSeq: 8, lastSeq: 8, seg: 0, segLast: true });
  expect(client.readHistory).toHaveBeenCalledWith('demo', { count: 1000 }, expect.any(Number));
  expect(client.readOutput).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(32);
  expect(p.types()).toEqual(['term.opened', 'term.out', 'x-term-size', 'term.out']);
  expect(p.heard[2]).toMatchObject({ size: { cols: 100, rows: 4 } });
  expect(p.out()[1]).toMatchObject({ firstSeq: 9, lastSeq: 9 });
  expect(p.text()).toBe(reset + 'above\r\n\n' + composeScreenPaint(frame) + '32mLIVE');
  expect(client.readOutput.mock.calls.map(call => call[1])).toEqual([8, 9]);
});

it('keeps two observers independent of frozen live ranges and a whole resume exact', async () => {
  const { page, bridge, client, chunks, state, frame } = observer();
  bridge.rangeIndex.recordRange('session', 'g', 'i', { firstSeq: 8, lastSeq: 9 });
  const [a, b] = await Promise.all([page(2, 0), page(3)]);
  expect(a.types()).toEqual(['term.opened']);
  expect(b.text()).toContain(composeScreenPaint(frame));
  state.latestSeq = 9;
  chunks.push({ seq: 9, data: 'LIVE' });
  await a.grant();
  await vi.advanceTimersByTimeAsync(32);
  expect(a.text()).toBe(b.text());
  expect(a.text().endsWith('\x1b[LIVE')).toBe(true);
  // No screen can hand out a gap cursor before 2. Replay this unambiguous cursor exactly.
  const whole = await page(4, 8, 1);
  expect(whole.text()).toBe(chunks.slice(1).map(c => c.data).join(''));
  expect(whole.out().at(-1)).toMatchObject({ firstSeq: 8, lastSeq: 9 });
  expect(client.snapshot).toHaveBeenCalledTimes(2);
});

it('restores both buffers, cursor and modes at a new size without touching tmux', async () => {
  const { page, shot, frame, catalogue, client } = observer();
  shot.frame = { ...frame, cols: 41, alternate: ['alt', 'screen'], normalCursor: { x: 1, y: 0 } };
  const p = await page();
  expect(p.heard[0]).toMatchObject({ size: { cols: 41, rows: 2 } });
  expect(p.text()).toContain(composeScreenPaint(shot.frame));
  expect(p.text()).toContain('\x1b[?1049h');
  expect(projectJoinedCatalogueRow({ sessionId: 'tmux', state: 'running', hostKind: 'tmux', operable: false,
    presenceFresh: false, excluded: false })).toMatchObject({ operabilityReason: 'not-operable-tmux' });
  catalogue.resolveOpen = async sid => ({ ok: false, sid, reason: 'not-operable' });
  const calls = client.snapshot.mock.calls.length;
  expect((await page(3)).heard).toMatchObject([{ t: 'err', code: 'not-operable' }]);
  expect(client.snapshot).toHaveBeenCalledTimes(calls);
});

it('retains the same multibyte paint through credit pauses and starts live only after its last byte', async () => {
  const { page, shot, frame, client, chunks, state } = observer();
  shot.frame = { ...frame, normal: ['€'.repeat(78_000), 'synthetic-password'] };
  const p = await page(2, 1);
  expect(p.out()[0]).toMatchObject({ seg: 0, segLast: false, firstSeq: 8 });
  chunks.push({ seq: ++state.latestSeq, data: 'live' });
  for (let i = 1; i < 15; i++) {
    await p.grant(1);
    expect(p.out()[i]).toMatchObject({ seg: i, segLast: i === 14, firstSeq: 8, lastSeq: 8 });
  }
  expect(client.snapshot).toHaveBeenCalledOnce();
  expect(client.readOutput).not.toHaveBeenCalled();
  const expected = reset + composeScreenPaint(shot.frame);
  expect(p.text() === expected).toBe(true);
  await p.grant();
  expect(p.text() === expected + 'live').toBe(true);
});

it.each([0, 1, 2].flatMap(n => (['link', 'peer-close'] as const).map(reason => ({ n, reason }))))(
  'reopens after $reason cuts an initial screen and a gap after $n segments', async ({ n, reason }) => {
  const { page, bridge, shot, frame, client } = observer();
  shot.frame = { ...frame, normal: ['A'.repeat(2 * segment), 'B'] };
  const cut = (ch: number) => reason === 'link'
    ? bridge.onLinkLost?.({ linkGeneration: 1, reason, at: 0 }) : bridge.onClose?.(ch, reason);
  const initial = await page(2, n);
  expect(initial.out()).toHaveLength(n);
  if (n) expect(initial.out().at(-1)).toMatchObject({ segLast: false, firstSeq: 8 });
  cut(2);
  const restart = await page(3, 8, null, n * segment);
  expect(restart.types()).toEqual(['term.opened', 'term.out', 'term.out', 'term.out']);
  expect(restart.text() === reset + 'above\r\n\n' + composeScreenPaint(shot.frame)).toBe(true);
  cut(3);
  const resume = await page(4, n, 7, segment);
  expect(resume.types()).toEqual(['term.gap', 'term.opened', ...Array(n).fill('term.out')]);
  expect(resume.heard[0]).toMatchObject({ fromSeq: 1, toSeq: 7 });
  cut(4);
  const retry = await page(5, 8, 7, n * segment);
  expect(retry.text() === restart.text()).toBe(true);
  cut(5);
  expect((await page(6, 8, 8)).types()).toEqual(['term.opened']);
  expect(client.readOutput).not.toHaveBeenCalled();
});

it('never sends a paused segment after a withdrawal', async () => {
  const { page, shot, frame, withdraw } = observer();
  shot.frame = { ...frame, normal: ['A'.repeat(2 * segment), 'B'] };
  const p = await page(2, 1);
  expect(p.out()[0]).toMatchObject({ segLast: false });
  withdraw();
  await p.grant();
  await tick();
  expect(p.types()).toEqual(['term.opened', 'term.out', 'err', 'term.close']);
});

it('repairs the same ambiguous cursor independently on another page, even after broker credit', async () => {
  const { page, bridge, client, frame } = observer();
  const expected = reset + 'above\r\n\n' + composeScreenPaint(frame);
  const range = bridge.rangeIndex.recordRange('session', 'g', 'i', { firstSeq: 4, lastSeq: 6 });
  const partial = await page(2, 0, 7, segment);
  expect(partial.types()).toEqual(['term.gap', 'term.opened']);
  expect(bridge.rangeIndex.getRangeStartingAt('session', 'g', 'i', 4)).toEqual(range);
  expect((await page(3, 8, 7)).text()).toBe(expected);
  await partial.grant();
  expect(partial.out().at(-1)).toMatchObject({ firstSeq: 8, segLast: true });
  await partial.grant(); // Full credit again proves the final record reached the broker.
  bridge.onClose?.(2, 'link');
  expect((await page(4, 8, 7)).text()).toBe(expected);
  expect(client.snapshot).toHaveBeenCalledTimes(3);
  expect(client.readOutput.mock.calls.map(call => call[1])).toEqual([8, 8]);
});

it('sends the newer screen when a gap cursor matches the state sampled before the snapshot', async () => {
  const { page, bridge, state, shot, frame, history, client, chunks } = observer();
  const cut = await page(2, 0, 4, segment);
  expect(cut.heard[0]).toMatchObject({ t: 'term.gap', toSeq: 7 });
  bridge.onClose?.(2, 'link');

  // The first state reply is stale. Output advances while the observer takes the screen.
  client.state = async () => ({ ...state, latestSeq: 7 });
  history.seq = 9;
  client.snapshot.mockImplementation(async () => {
    state.latestSeq = 9;
    shot.frame = { ...frame, seq: 9, normal: ['new', 'screen'] };
    return { ...shot, latestSeq: 9, state };
  });
  const retry = await page(3, 8, 7);
  expect(client.snapshot).toHaveBeenCalledTimes(2);
  expect(retry.types()).toEqual(['term.gap', 'term.opened', 'term.out']);
  expect(retry.heard[1]).toMatchObject({ latestSeq: 9 });
  expect(retry.out()[0]).toMatchObject({ firstSeq: 9, lastSeq: 9, segLast: true });
  chunks.push({ seq: ++state.latestSeq, data: 'live' });
  await vi.advanceTimersByTimeAsync(16);
  expect(retry.text()).toBe(reset + 'above\r\n\n' + composeScreenPaint(shot.frame) + 'live');
  expect(client.readOutput.mock.calls[0]?.[1]).toBe(9);
});

it('drops a stalled history read immediately on close and never asks for the screen', async () => {
  const { client, page, bridge } = observer();
  client.readHistory.mockImplementation(() => new Promise(() => {}));
  const p = await page();
  expect(client.readHistory).toHaveBeenCalledOnce();
  bridge.onClose?.(2, 'peer-close');
  await tick();
  expect(vi.getTimerCount()).toBe(0);
  expect(p.heard).toEqual([]);
  expect(client.snapshot).not.toHaveBeenCalled();
  expect(client.readOutput).not.toHaveBeenCalled();
});
