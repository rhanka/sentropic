import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composeScreenPaint } from '../../src/workstation/terminal/screen-shadow.js';
import { observer, reset, segment, tick } from './fixtures/terminal-observer.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it.each(['refused', 'partial', 'short', 'huge', 'generation', 'incarnation', 'id', 'pid', 'state', 'behind'])(
  'tries the screen then falls back to the original replay for %s', async issue => {
    const { page, frame, shot, client, chunks } = observer();
    if (issue === 'refused') client.snapshot.mockRejectedValue(new Error('unknown request'));
    if (issue === 'partial') shot.frame = { ...frame, coverage: 'partial' };
    if (issue === 'short') shot.frame = { ...frame, normal: ['one row only'] };
    if (issue === 'huge') shot.frame = { ...frame, normal: ['x'.repeat(512 * 1024), 'b'] };
    if (issue === 'generation') shot.generation = 'other';
    if (issue === 'incarnation') shot.incarnation = 'other';
    if (issue === 'id') shot.state = { ...shot.state, id: 'another' };
    if (issue === 'pid') shot.state = { ...shot.state, pid: 50 };
    if (issue === 'state') shot.state = { ...shot.state, generation: 'other' };
    if (issue === 'behind') shot.frame = { ...frame, seq: 7 };
    const p = await page();
    expect(client.snapshot).toHaveBeenCalled();
    expect(p.text()).toBe(chunks.map(c => c.data).join(''));
    expect(client.readOutput.mock.calls[0]?.[1]).toBe(0);
  });

it('keeps legacy and short replays but rejects an unprovable partial first screen', async () => {
  const { page, client, frame, state, chunks } = observer();
  const { snapshot, readHistory } = client;
  Object.assign(client, { snapshot: undefined, readHistory: undefined });
  chunks[0]!.data = 'a'.repeat(2 * segment);
  expect((await page()).out()[0]).toMatchObject({ firstSeq: 1 });
  const cut = await page(3, 8, null, segment);
  expect(cut.heard).toMatchObject([{ t: 'err', code: 'resume-unavailable' }]);
  chunks[1]!.data = 'b'.repeat(segment) + 'end';
  // Without a screen the legacy path replays the entire interrupted chunk.
  const replay = await page(4, 8, 1, segment);
  expect(replay.out().slice(0, 2)).toMatchObject([
    { firstSeq: 2, seg: 0, segLast: false }, { firstSeq: 2, seg: 1, segLast: true },
  ]);
  Object.assign(client, { snapshot, readHistory });
  expect((await page(5)).text()).toContain(composeScreenPaint(frame));
  chunks.length = state.latestSeq = 2;
  expect((await page(6)).out()[0]).toMatchObject({ firstSeq: 1 });
  expect(snapshot).toHaveBeenCalledOnce();
});

it('uses a single 8 second deadline even if the native client ignores both timeouts', async () => {
  const { page, shot, client } = observer();
  let answer!: (value: typeof shot) => void;
  client.readHistory.mockImplementation(() => new Promise(() => {}));
  client.snapshot.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const p = await page();
  expect(p.types()).toEqual([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(client.snapshot).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(7500);
  expect(p.text()).toContain('old-1');
  answer(shot);
  await tick();
  expect(p.types()).toEqual(['term.opened', 'term.out']);
});

it('rejects a late snapshot even when the timer callback has not run yet', async () => {
  const { page, shot, client } = observer();
  client.snapshot.mockImplementation(async () => {
    vi.setSystemTime(Date.now() + 8001);
    return shot;
  });
  const p = await page();
  expect(client.snapshot).toHaveBeenCalledOnce();
  expect(p.text()).toContain('old-1');
});

it.each(['no reply', 'other incarnation', 'wrong sequence', 'wrong width', 'other generation', 'incomplete', 'throws'])(
  'opens with the screen alone for history with %s', async problem => {
    const { page, history, client, frame } = observer();
    if (problem === 'no reply') client.readHistory.mockImplementation(() => new Promise(() => {}));
    if (problem === 'other incarnation') history.incarnation = 'unrelated';
    if (problem === 'wrong sequence') history.seq = 7;
    if (problem === 'wrong width') Object.assign(history, { cols: 99 });
    if (problem === 'other generation') history.generation = 'elsewhere';
    if (problem === 'incomplete') history.total++;
    if (problem === 'throws') client.readHistory.mockImplementation(() => { throw new Error('unsupported'); });
    const p = await page();
    await vi.advanceTimersByTimeAsync(500);
    expect(p.text()).toBe(reset + composeScreenPaint(frame));
    expect(client.readHistory.mock.calls.length).toBeLessThanOrEqual(8);
  });

it('uses the complete screen if a retry to align history stalls', async () => {
  const { page, history, client, frame } = observer();
  history.seq--;
  client.snapshot.mockImplementationOnce(client.snapshot.getMockImplementation()!)
    .mockImplementation(() => new Promise(() => {}));
  const p = await page();
  await vi.advanceTimersByTimeAsync(500);
  expect(p.text()).toBe(reset + composeScreenPaint(frame));
});

it.each(['identity', 'partial', 'oversize', 'throws', 'rewind'])(
  'keeps the first valid screen when the next history alignment attempt fails (%s)', async fault => {
    const { page, history, client, shot, frame, state } = observer();
    history.seq--;
    const retry = { ...shot };
    if (fault === 'identity') retry.incarnation = 'other';
    if (fault === 'partial') retry.frame = { ...frame, coverage: 'partial' };
    if (fault === 'oversize') retry.frame = { ...frame, pen: 'x'.repeat(512 * 1024) };
    if (fault === 'throws') Object.defineProperty(retry, 'frame', { get() { throw new Error('bad frame'); } });
    if (fault === 'rewind') {
      client.state = async () => ({ ...state, latestSeq: 7 });
      retry.frame = { ...frame, seq: 7 };
    }
    client.snapshot.mockResolvedValueOnce(shot).mockResolvedValueOnce(retry);
    const p = await page(2, 8, 4);
    expect(client.snapshot).toHaveBeenCalledTimes(2);
    expect(p.types()).toEqual(['term.gap', 'term.opened', 'term.out']);
    expect(p.out()[0]).toMatchObject({ firstSeq: 8, lastSeq: 8, segLast: true });
    expect(p.text()).toBe(reset + composeScreenPaint(frame));
    expect(client.readOutput).not.toHaveBeenCalled();
  });

it('uses the frame to verify a whole cursor ahead of a stale state reply', async () => {
  const { page, client, state, shot, frame } = observer();
  client.state = async () => ({ ...state, latestSeq: 6, cols: 40 });
  const current = await page(2, 8, 8);
  expect(current.heard).toMatchObject([{ t: 'term.opened', latestSeq: 8, size: { cols: 80 }, gap: null }]);
  expect((await page(3, 8, 7)).text()).toContain(composeScreenPaint(frame));
  expect((await page(4, 8, 9)).heard).toMatchObject([{ t: 'err', code: 'resume-unavailable' }]);
  expect((await page(5, 8, 8, segment)).heard).toMatchObject([{ t: 'err', code: 'resume-unavailable' }]);
  shot.frame = { ...frame, coverage: 'partial' };
  expect((await page(6, 8, 8)).heard).toMatchObject([{ t: 'err', code: 'resume-unavailable' }]);
  expect(client.readOutput).not.toHaveBeenCalled();
});

it.each([false, true])('finishes the paused screen before exit, with a final live chunk %s', async tail => {
  const { page, shot, state, client, chunks } = observer();
  shot.frame = { ...shot.frame, normal: ['x'.repeat(segment), 'last'] };
  client.snapshot.mockImplementation(async () => {
    if (tail) chunks.push({ seq: ++state.latestSeq, data: 'end' });
    Object.assign(state, { status: 'exited', exit: { exitCode: 7 } });
    return { ...shot, state, latestSeq: state.latestSeq };
  });
  const p = await page(2, 1);
  expect(p.types()).toEqual(['term.opened', 'term.out']);
  expect(p.out()[0]).toMatchObject({ firstSeq: 8, segLast: false });
  await p.grant();
  expect(p.text() === reset + 'above\r\n\n' + composeScreenPaint(shot.frame) + (tail ? 'end' : '')).toBe(true);
  expect(p.heard.at(-1)).toMatchObject({ t: 'term.exit', exitCode: 7 });
  expect(p.types().filter(t => t === 'term.exit')).toHaveLength(1);
});

it('keeps the last 1000 lines at most and charges the reset and UTF-8 in the limits', async () => {
  const { page, history, shot, frame } = observer();
  history.lines = Array.from({ length: 1002 }, (_, i) => 'line-' + i);
  history.total = history.lines.length;
  const first = await page();
  expect(first.text().match(/line-/g)).toHaveLength(1000);
  expect(first.text()).toContain('line-2\r\n');
  history.lines.fill('🧪'.repeat(50));
  history.lines[1001] = 'last';
  const second = await page(3);
  expect(second.text()).toContain('last\r\n');
  expect(second.out().at(-1)).toMatchObject({ segLast: true });
  expect(Buffer.byteLength(second.text())).toBeLessThanOrEqual(131_072);
  const remaining = 512 * 1024 - Buffer.byteLength(composeScreenPaint(frame));
  shot.frame = { ...frame, pen: frame.pen + 'x'.repeat(remaining) };
  expect((await page(4)).text().startsWith('old-1')).toBe(true);
});
