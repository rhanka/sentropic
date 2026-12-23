import { expect, it, vi } from 'vitest';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readPublishedQualifiedClock } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { epoch, identity, rollingLink } from './fixtures/rolling-link.js';

it.each(['silence', 'stale', 'hard', 'past hard', 'new socket', 'too late', 'regression', 'data', 'flood', 'second stall', ...Object.keys(identity)])(
  'cuts without publishing after a freeze with %s', async scenario => {
    const onOpen = vi.fn();
    const { advance, renew, send, client, peer, store, box, sent } = await rollingLink({ terminalConsumer: { onOpen } },
      scenario === 'hard' ? 7500 : 12_000);
    advance(8000);
    expect(sent).toEqual([]);
    if (scenario === 'too late') advance(51, false);
    if (scenario !== 'silence') renew(scenario === 'stale' ? 8000 : 9800);
    if (scenario in identity) renew(11800, { [scenario]: '99' });
    if (scenario === 'flood') for (let i = 0; i < 64; i++) renew(9801 + i);
    if (scenario === 'second stall') advance(400, false);
    if (scenario === 'past hard') renew(12001);
    if (scenario === 'regression') renew(9700);
    if (scenario === 'new socket') peer.onClose('ws-close-1000');
    if (scenario === 'data') send('term.open', { ch: 2, mode: 'observe', sid: 'test', afterSeq: null, receivedSegBytes: 0 });
    await Promise.resolve();
    advance(50);
    await Promise.resolve();
    expect(onOpen).not.toHaveBeenCalled();
    expect(client.getState()).toBe(scenario === 'hard' ? 'hard-expired' : 'disconnected');
    expect(readRunnerAuthority(store).state).toBe('invalid');
    expect(readPublishedQualifiedClock(box).state).toBe('absent');
  });

it('cuts at the real deadline while awake, leaving neither half of the grant', async () => {
  const { client, advance, store, box } = await rollingLink();
  advance(5799);
  expect(client.getState()).toBe('ready');
  advance(1);
  expect(client.getState()).toBe('disconnected');
  expect(readRunnerAuthority(store).state).toBe('invalid');
  expect(readPublishedQualifiedClock(box).state).toBe('absent');
});

it.each([['superseded', 'superseded'], ['bye', 'stopped'], ['enrol.lifecycle', 'hard-expired']])(
  'honours %s even behind a live candidate', async (order, state) => {
    const { client, advance, renew, send, open } = await rollingLink();
    advance(8000);
    renew(9800);
    send(order, order === 'enrol.lifecycle' ? { kind: 'hard-expired' } : {});
    advance(50);
    advance(60_000);
    expect(client.getState()).toBe(state);
    expect(open).toHaveBeenCalledTimes(1);
  });

it('does not let a pre-freeze sample or a slow wake sample republish authority', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const { advance, renew, store, client } = await rollingLink({ clockSampler: { async sample() {
    if (++calls > 1) await pending;
    return { ok: true, sample: { bootTimeMs: 100000, utcMs: epoch, utcErrorBoundMs: 10 } };
  } } });
  renew(7800);
  advance(8000);
  renew(11800);
  advance(50);
  finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(calls).toBe(3);
  expect(client.getState()).toBe('disconnected');
  expect(readRunnerAuthority(store).state).toBe('invalid');
});
