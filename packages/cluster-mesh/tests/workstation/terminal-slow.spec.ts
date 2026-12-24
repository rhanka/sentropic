import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composeScreenPaint } from '../../src/workstation/terminal/screen-shadow.js';
import { controls } from './fixtures/control-link.js';
import { observer, reset, segment, tick } from './fixtures/terminal-observer.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function slow(input?: Parameters<typeof observer>[0], records = 8) {
  const host = observer(input);
  const { client, frame, shot, state, chunks } = host;
  const p = await host.page(2, records);
  p.heard.length = 0;
  client.snapshot.mockClear();
  client.readHistory.mockClear();
  function evict(seq: number, text = 'present') {
    state.latestSeq = shot.latestSeq = seq;
    shot.state = { ...state };
    shot.frame = { ...frame, seq, normal: [text, 'end'] };
    chunks.splice(0, chunks.length, { seq: seq - 1, data: 'old' }, { seq, data: 'tail' });
  }
  client.readOutput.mockImplementation(async (_, after) => ({
    ...state, state: { ...state }, chunks: chunks.filter(c => c.seq > after), terminalModePrefix: 'prefix',
    gap: after < chunks[0]!.seq - 1 ? { fromSeq: after + 1, toSeq: chunks[0]!.seq - 1 } : null,
  }));
  evict(9398);
  return { ...host, p, evict };
}

it('replaces the entire retained ring at K, then resumes at K+1 without a history read', async () => {
  const { client, bridge, p, evict, chunks, state, shot } = await slow();
  const index = bridge.rangeIndex;
  index.recordRange('session', 'g', 'i', { firstSeq: 9397, lastSeq: 9398 });
  chunks[0]!.data = 'old'.repeat(1_300_000);
  client.snapshot.mockImplementation(async () => {
    evict(9500);
    shot.frame = { ...shot.frame, cols: 96 };
    chunks.push({ seq: ++state.latestSeq, data: 'LIVE' });
    return { ...shot, latestSeq: state.latestSeq, state };
  });
  await advance(32);
  const marker = { fromSeq: 9499, toSeq: 9499 };
  expect(p.heard.slice(0, 3)).toMatchObject([
    { t: 'term.gap', ...marker }, { t: 'term.opened', gap: marker, latestSeq: 9500, size: { cols: 96 } },
    { t: 'term.out', firstSeq: 9500, lastSeq: 9500, seg: 0, segLast: true },
  ]);
  expect(p.text()).toBe(reset + composeScreenPaint(shot.frame) + 'LIVE');
  expect(client.readOutput.mock.calls.map(call => call[1])).toEqual([8, 9500]);
  expect(client.readHistory).not.toHaveBeenCalled();
  expect(index.getRangeStartingAt('session', 'g', 'i', 9397)).toBeDefined();
});

it.each([20, 240])('coalesces evictions every %i ms and sends the final prompt without more credit', async ms => {
  const { p, client, evict, state, chunks } = await slow();
  const count = ms === 20 ? 100 : 10;
  for (let i = 1; i <= count; i++) {
    evict(10_000 * i, 'stream');
    await p.grant();
    await advance(ms);
  }
  expect(p.types().filter(t => t === 'term.gap')).toHaveLength(1);
  expect(client.snapshot).toHaveBeenCalledOnce();
  expect(client.readOutput.mock.calls.length).toBeLessThan(20);
  evict(1_010_000, 'prompt');
  await advance(500);
  expect(p.text()).toContain('prompt');
  expect(p.text()).not.toContain('old');
  expect(client.snapshot).toHaveBeenCalledTimes(2);
  chunks.push({ seq: ++state.latestSeq, data: 'live' });
  await advance(32);
  expect(p.text().endsWith('live')).toBe(true);
});
