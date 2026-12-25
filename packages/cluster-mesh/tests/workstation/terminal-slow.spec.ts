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

it.each(['generation', 'incarnation'])('flushes the pending tail before exit on a gap from a new %s', async field => {
  const { page, chunks, client, state } = observer(undefined, 16);
  const p = await page();
  p.heard.length = 0;
  chunks.push({ seq: ++state.latestSeq, data: 'last line' });
  await p.grant();
  expect(p.heard).toEqual([]);

  // The next credit arrives inside the coalescing window for chunk 9.
  const next = { ...state, [field]: 'replacement', latestSeq: 20 };
  client.readOutput.mockResolvedValueOnce({
    ...next, state: next, gap: { fromSeq: 9, toSeq: 19 }, chunks: [{ seq: 20, data: 'foreign' }],
  });
  await p.grant();
  await advance(32);
  expect(p.heard).toMatchObject([
    { t: 'term.out', incarnation: 'i', firstSeq: 9, lastSeq: 9 },
    { t: 'term.exit', incarnation: 'i' },
  ]);
  expect(p.text()).toBe('last line');
});

it('closes the channel on a replay exception and allows a fresh open', async () => {
  const { client, state, p, bridge, page } = await slow();
  client.readOutput.mockResolvedValueOnce({
    ...state, state, gap: { fromSeq: 9, toSeq: 9396 },
    get chunks(): never { throw new Error('unreadable replay'); },
  });
  await advance(16);
  expect(p.heard).toMatchObject([{ t: 'err', code: 'host-unavailable', retryable: true }, { t: 'term.close' }]);
  expect(bridge.activeChannelCount()).toBe(0);
  expect(client.close).toHaveBeenCalledOnce();
  expect((await page(3)).out()).toMatchObject([{ lastSeq: 9398 }]);
});

it('repairs immediately after a full quiet interval without credit or polls', async () => {
  const { p, client, evict } = await slow(undefined, 2);
  await advance(16);
  expect(p.out()).toHaveLength(1);
  await advance(300);
  expect(client.readOutput).toHaveBeenCalledOnce();
  evict(12_000, 'fresh prompt');
  await p.grant();
  expect(client.snapshot).toHaveBeenCalledTimes(2);
  expect(p.text()).toContain('fresh prompt');
});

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

it('serializes a pending capture and a second eviction across partial credit', async () => {
  const { p, client, evict, shot } = await slow(undefined, 2);
  let complete!: () => void;
  evict(100, 'a'.repeat(segment));
  const first = reset + composeScreenPaint(shot.frame);
  client.snapshot.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve(shot); }));
  await advance(16);
  await p.grant(1);
  await advance(32);
  expect(p.heard).toEqual([]);
  expect(client.readOutput).toHaveBeenCalledOnce();
  complete();
  await tick();
  expect(p.out()).toMatchObject([{ firstSeq: 100, seg: 0, segLast: false }]);
  evict(200);
  await advance(250);
  expect(client.readOutput).toHaveBeenCalledOnce();
  await p.grant();
  await advance(500);
  expect(p.out().map(r => [r.firstSeq, r.seg])).toEqual([[100, 0], [100, 1], [200, 0]]);
  expect(p.text()).toBe(first + reset + composeScreenPaint(shot.frame));
});

it.each(['partial', 'stale', 'foreign', 'timeout'])('keeps the real gap and retained bytes on %s screen', async issue => {
  const { p, shot, client, state } = await slow();
  if (issue === 'partial') shot.frame = { ...shot.frame, coverage: 'partial' };
  if (issue === 'stale') shot.frame = { ...shot.frame, seq: state.latestSeq - 1 };
  if (issue === 'foreign') shot.state = { ...shot.state, pid: 7 };
  if (issue === 'timeout') client.snapshot.mockImplementation(() => new Promise(() => {}));
  await advance(issue === 'timeout' ? 8020 : 16);
  expect(client.snapshot).toHaveBeenCalledOnce();
  expect(p.heard).toMatchObject([
    { t: 'term.gap', fromSeq: 9, toSeq: 9396 }, { t: 'term.opened', latestSeq: 9398, modePrefix: 'prefix' },
    { t: 'term.out', firstSeq: 9397, lastSeq: 9398 },
  ]);
  expect(p.text()).toBe('oldtail');
});

async function controlledSlow() {
  const address = { sid: 'session', generation: 'g', incarnation: 'i' };
  const { input, port, acquire, withShareAllowed, runnerAuthority } = controls({
    async acquire(id, controllerId) {
      return { granted: true, lease: { ...address, role: 'controller', id, controllerId, epoch: 1 } };
    },
  });
  const host = await slow(input, 2);
  acquire(2, address);
  await tick();
  expect(host.p.heard.at(-1)).toMatchObject({ state: 'granted' });
  const key = async (inSeq: number, text = '\r', epoch = 1) => {
    host.bridge.onRecord?.(2, { ...address, v: 1, ch: 2, t: 'term.in', s: 2, epoch, inSeq,
      origin: 'user', ackThrough: 0, dataB64: Buffer.from(text).toString('base64') });
    await tick();
    return host.p.heard.at(-1);
  };
  return { ...host, input, key, port, address, withShareAllowed, runnerAuthority };
}

it('keeps the same control epoch for Ctrl-C after refusing a key during endless output', async () => {
  const { p, input, evict, key, port } = await controlledSlow();
  const release = vi.spyOn(port, 'release');
  await advance(16);
  evict(15_000);
  await p.grant();
  await advance(16);
  evict(30_000);
  expect(await key(1, 'x')).toMatchObject({ t: 'term.in.ack', result: 'refused', reason: 'channel-not-ready' });
  expect(input.heldLeaseCount()).toBe(1);
  expect(release).not.toHaveBeenCalled();
  expect(await key(2, '\x03')).toMatchObject({ result: 'applied' });
  expect(port.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ epoch: 1 }), '\x03');
  expect(p.heard.filter(r => r.t === 'term.ctl.state')).toMatchObject([{ state: 'granted', epoch: 1 }]);
});

it('accepts exactly one Ctrl-C during repeated evictions, once per authorized sequence', async () => {
  const { p, evict, port, key, bridge, address, withShareAllowed, runnerAuthority } = await controlledSlow();
  await advance(16);
  evict(15_000);
  await p.grant();
  await advance(16);
  evict(30_000);
  await advance(150);
  expect(p.out()).toHaveLength(1);
  expect(await key(1, '\x03', 2)).toMatchObject({ result: 'refused', reason: 'not-controller' });
  expect(await key(2, '\x03')).toMatchObject({ result: 'refused', reason: 'out-of-order' });
  let seq = 0;
  withShareAllowed.mockReturnValueOnce({ allowed: false, reason: 'excluded' });
  expect(await key(++seq, '\x03')).toMatchObject({ result: 'refused', reason: 'excluded' });
  runnerAuthority.mockReturnValueOnce({ allowed: false, reason: 'stale-share-revision' });
  expect(await key(++seq, '\x03')).toMatchObject({ result: 'refused', reason: 'stale-share-revision' });
  for (const text of ['\r', ' \x1b', '\x7f', 'a\x03', '\x03\r', '\x03\x03', '\ufeff\x03']) {
    expect(await key(++seq, text)).toMatchObject({ result: 'refused', reason: 'channel-not-ready' });
  }
  expect(port.write).not.toHaveBeenCalled();
  expect(await key(++seq, '\x03')).toMatchObject({ result: 'applied', inSeq: seq });
  expect(await key(seq, '\x03')).toMatchObject({ result: 'applied', inSeq: seq });
  expect(await key(++seq)).toMatchObject({ result: 'refused', reason: 'channel-not-ready' });
  expect(port.write).toHaveBeenCalledExactlyOnceWith(expect.anything(), '\x03');
  bridge.onRecord?.(2, { ...address, v: 1, ch: 2, t: 'term.stop', s: 3 });
  await tick();
  expect(port.stopIfIncarnation).toHaveBeenCalledExactlyOnceWith('demo', 'g', 'i');
});

it.each(['screen', 'no screen', 'snapshot pending', 'queued'])('logs refused typing until the last segment of the %s repair', async kind => {
  const { p, client, evict, chunks, shot, key, port } = await controlledSlow();
  let finish!: () => void;
  evict(100, 'a'.repeat(segment));
  if (kind === 'snapshot pending') {
    client.snapshot.mockImplementation(() => new Promise(resolve => { finish = () => resolve(shot); }));
  }
  if (kind === 'queued') {
    vi.mocked(port.write).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await key(1);
    await key(2);
  }
  if (kind === 'no screen') {
    Object.assign(client, { snapshot: undefined });
    chunks[0]!.data = 'z'.repeat(segment);
  }
  await advance(16);
  const blocked = kind === 'queued' ? 2 : 1;
  if (kind !== 'queued') {
    await key(blocked);
    expect(port.write).not.toHaveBeenCalled();
    expect(p.heard.at(-1)).toMatchObject({ t: 'term.in.ack', result: 'refused', reason: 'channel-not-ready', inSeq: 1 });
  }
  if (kind === 'snapshot pending') {
    expect(p.out()).toHaveLength(0);
    finish();
    await tick();
  }
  expect(p.out()).toHaveLength(1);
  await p.grant(1);
  expect(p.out().at(-1)).toMatchObject({ lastSeq: 100 });
  if (kind === 'no screen') {
    expect(p.heard[1]).toMatchObject({ fromSeq: 9, toSeq: 98 });
    expect(p.heard[2]).toMatchObject({ latestSeq: 100, modePrefix: 'prefix' });
    expect(p.text()).toBe('z'.repeat(segment) + 'tail');
  }
  if (kind === 'queued') {
    finish();
    await tick();
  }
  await key(blocked);
  expect(p.heard.at(-1)).toMatchObject({ t: 'term.in.ack', result: 'refused', inSeq: blocked });
  expect(port.write).toHaveBeenCalledTimes(blocked - 1);
  await key(blocked + 1);
  expect(port.write).toHaveBeenCalledTimes(blocked);
  expect(port.write).toHaveBeenLastCalledWith(expect.anything(), '\r');
});

it.each(['term.gap', 'term.opened'])('sends no bytes after a refused live %s', async kind => {
  const { p, bridge } = await slow();
  const send = p.ctx.sendControl;
  p.ctx.sendControl = r => r.t !== kind && send(r);
  await advance(32);
  expect(p.types()).toEqual(kind === 'term.gap' ? [] : ['term.gap']);
  expect(bridge.activeChannelCount()).toBe(0);
});

it('rechecks the grant after capture and at every resumed segment', async () => {
  const { p, evict, withdraw, bridge } = await slow(undefined, 2);
  evict(100, 'z'.repeat(segment));
  await advance(16);
  withdraw();
  await p.grant();
  expect(p.types()).toEqual(['term.gap', 'term.opened', 'term.out', 'err', 'term.close']);
  expect(p.out()[0]).toMatchObject({ firstSeq: 100, segLast: false });
  expect(bridge.activeChannelCount()).toBe(0);
});

it.each(['host', 'frame', 'tail'])('drains the last bytes through credit pauses on exit via %s', async via => {
  const { client, p, evict, shot, state, chunks } = await slow(undefined, 2);
  evict(100, 'z'.repeat(segment));
  const exit = { exitCode: 7 };
  if (via !== 'frame') Object.assign(state, { status: 'exited', exit });
  client.snapshot.mockImplementation(async () => {
    if (via === 'tail') chunks.push({ seq: ++state.latestSeq, data: 'last'.repeat(5000) });
    Object.assign(state, { status: 'exited', exit });
    return { ...shot, latestSeq: state.latestSeq, state };
  });
  await advance(16);
  expect(p.types()).toEqual(['term.gap', 'term.opened', 'term.out']);
  if (via === 'tail') {
    await p.grant(2);
    expect(p.out().at(-1)).toMatchObject({ firstSeq: 101, segLast: false });
    expect(p.types()).not.toContain('term.exit');
  }
  await p.grant();
  expect(p.text()).toBe(reset + composeScreenPaint(shot.frame) + (via === 'tail' ? 'last'.repeat(5000) : ''));
  expect(p.heard.at(-1)).toMatchObject({ t: 'term.exit', exitCode: 7 });
});

it.each(['probing', 'capturing'])('reads through a host exit while %s', async when => {
  const { client, p, evict, shot, state, chunks } = await slow();
  const exit = { exitCode: 12 };
  let finish!: () => void;
  if (when === 'probing') {
    await advance(16);
    evict(10_000);
  } else {
    client.snapshot.mockImplementation(() => new Promise(resolve => { finish = () => resolve(shot); }));
  }
  await advance(16);
  Object.assign(state, { status: 'exited', exit });
  expect(client.snapshot).toHaveBeenCalledOnce();
  if (when === 'probing') evict(11_000, 'final');
  else chunks.push({ seq: ++state.latestSeq, data: 'final' });
  if (when === 'capturing') finish();
  await advance(250);
  expect(p.text()).toContain('final');
  expect(p.heard.at(-1)).toMatchObject({ t: 'term.exit', exitCode: 12 });
  expect(p.types().filter(t => t === 'term.exit')).toHaveLength(1);
});

it('withholds a live repair revoked while awaiting the screen', async () => {
  const { p, client, shot, withdraw } = await slow();
  client.snapshot.mockImplementation(async () => { withdraw(); return shot; });
  await advance(16);
  expect(client.snapshot).toHaveBeenCalledOnce();
  expect(p.heard).toMatchObject([{ t: 'err', code: 'excluded' }, { t: 'term.close' }]);
});

it('restarts a probe when credit returns after the timer fired without credit', async () => {
  const { p, evict, client } = await slow();
  await advance(16);
  evict(12_000, 'final');
  await advance(16);
  await p.grant(0);
  await advance(300);
  await p.grant();
  await advance(500);
  expect(p.text()).toContain('final');
  expect(client.snapshot).toHaveBeenCalledTimes(2);
});

it('does not read from K-1 on a grant nested inside a repair header', async () => {
  const { p, client } = await slow();
  const send = p.ctx.sendControl;
  p.ctx.sendControl = r => {
    if (r.t === 'term.opened') void p.grant();
    return send(r);
  };
  await advance(16);
  expect(client.readOutput.mock.calls.map(call => call[1])).toEqual([8]);
  expect(p.out()).toMatchObject([{ firstSeq: 9398 }]);
});

it('closes before the catalogue drops the identity and discards any late capture', async () => {
  const { p, client, unavailable, shot, withdraw } = await slow();
  let finish!: () => void;
  client.snapshot.mockImplementation(() => new Promise(resolve => { finish = () => resolve(shot); }));
  await advance(16);
  expect(client.snapshot).toHaveBeenCalledOnce();
  unavailable({ sid: 'session', reason: 'exit', generation: 'g', incarnation: 'i', exit: { exitCode: 3 } });
  withdraw();
  expect(p.heard).toMatchObject([{ t: 'term.exit', exitCode: 3 }]);
  finish();
  await advance(100);
  expect(p.types()).toEqual(['term.exit']);
});

it('repairs the first eviction of a separate burst immediately once caught up', async () => {
  const { p, evict, client } = await slow();
  await advance(500);
  evict(11_000, 'new burst');
  await advance(16);
  expect(p.text()).toContain('new burst');
  expect(client.snapshot).toHaveBeenCalledTimes(2);
});
