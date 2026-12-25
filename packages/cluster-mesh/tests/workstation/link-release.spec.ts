import { afterEach, expect, it, vi } from 'vitest';
import { TERMINAL_CONTROL_PORT_TIMEOUT_MS } from '../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import { controls, identity, settle } from './fixtures/control-link.js';

afterEach(() => vi.useRealTimers());
const receipt = { ...identity, id: identity.sid, controllerEpoch: 2 };

it('refuses even an interrupt and control sync when the catalogue expires', async () => {
  const { acquire, send, sync, frames, port, withShareAllowed } = controls();
  acquire();
  await settle();
  withShareAllowed.mockReturnValue({ allowed: false, reason: 'catalogue-stale' });
  send({ ...identity, v: 1, s: 2, ch: 2, t: 'term.in', epoch: 1, inSeq: 1,
    ackThrough: 0, origin: 'user', dataB64: 'Aw==' });
  sync(1);
  await settle();
  expect(port.write).not.toHaveBeenCalled();
  expect(frames.slice(1)).toEqual([
    { ch: 2, t: 'term.in.ack', result: 'refused', inSeq: 1, reason: 'catalogue-stale' },
    { ...identity, ch: 2, t: 'err', code: 'catalogue-stale', retryable: true },
  ]);
});

it.each(['write', 'reply'])('bounds the queue and native release together when the %s stalls', async stall => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let finishWrite!: () => void;
  let confirm!: (answer: unknown) => void;
  const write = vi.fn(() => new Promise<void>(resolve => { finishWrite = resolve; }));
  const native = vi.fn(() => new Promise(resolve => { confirm = resolve; }));
  const { acquire, connect, release, send, frames, port, sync } = controls({
    write, release: native, state: () => new Promise(() => {}),
  });
  acquire();
  await settle();
  const key = { ...identity, v: 1, s: 2, ch: 2, t: 'term.in', epoch: 1, inSeq: 1,
    ackThrough: 0, origin: 'user', dataB64: 'YQ==' } as const;
  send(key);
  await settle();
  expect(write).toHaveBeenCalledOnce();
  send({ ...key, s: 3, inSeq: 2 });
  release(1);
  acquire();
  await vi.advanceTimersByTimeAsync(TERMINAL_CONTROL_PORT_TIMEOUT_MS - 1);
  expect(port.close).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledOnce();
  if (stall === 'reply') finishWrite();
  await vi.advanceTimersByTimeAsync(1);
  expect(frames.slice(-2)).toMatchObject([
    { ...identity, state: 'lost-link', epoch: 1 }, { ...identity, state: 'refused-held' },
  ]);
  expect(port.close).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledOnce();
  acquire();
  await settle();
  expect(frames.at(-1)).toMatchObject({ ...identity, state: 'granted', epoch: 2 });
  if (stall === 'reply') confirm(receipt);
  else finishWrite();
  await settle();
  expect(native).toHaveBeenCalledTimes(stall === 'reply' ? 1 : 0);
  expect(write).toHaveBeenCalledOnce();
  expect(frames.at(-1)).toMatchObject({ state: 'granted', epoch: 2 });
  expect(frames.some(f => f.state === 'released')).toBe(false);
  sync(1);
  expect(frames.at(-1)).toMatchObject({ ...identity, state: 'lost-link', epoch: 1 });
});

it.each(['rejected', 'refused', 'stale', 'foreign', 'lost'])('reports loss on a %s native release and replays it', async failure => {
  const { acquire, frames, input, release, sync, port } = controls({
    async release() {
      if (failure === 'lost') return new Promise(() => {});
      if (failure === 'rejected') throw new Error('refused');
      if (failure === 'refused') return false;
      if (failure === 'foreign') return { ...receipt, incarnation: 'other' };
      return { ...receipt, controllerEpoch: 1 };
    },
  });
  acquire();
  await settle();
  vi.useFakeTimers();
  release(1);
  await vi.advanceTimersByTimeAsync(TERMINAL_CONTROL_PORT_TIMEOUT_MS);
  expect(input.heldLeaseCount()).toBe(0);
  expect(port.close).toHaveBeenCalledOnce();
  expect(frames.at(-1)).toMatchObject({ ...identity, epoch: 1, state: 'lost-link' });
  sync(1);
  expect(frames.at(-1)).toMatchObject({ ...identity, epoch: 1, state: 'lost-link' });
  expect(frames.some(f => f.state === 'released')).toBe(false);
});

it('closes the native port before reporting a confirmed release', async () => {
  let confirm!: (answer: unknown) => void;
  const releaseReply = new Promise(resolve => { confirm = resolve; });
  const atClose: unknown[] = [];
  const { acquire, frames, release } = controls({
    release: () => releaseReply,
    close() { atClose.push(frames.at(-1)?.state); },
  });
  acquire();
  await settle();
  release(1);
  await settle();
  expect(frames.at(-1)?.state).toBe('granted');
  expect(atClose).toEqual([]);
  confirm(receipt);
  await settle();
  expect(atClose).toEqual(['granted']);
  expect(frames.at(-1)).toMatchObject({ ...identity, state: 'released', epoch: 1 });
});

it.each(['confirmed', 'failed', 'cancelled'])('orders close and reacquire on one session only (%s)', async outcome => {
  let finish!: (result: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const { attach, acquire, input, frames, connect, port } = controls({ release: () => pending });
  acquire();
  await settle();
  input.onChannelClose(2, 'peer-close');
  attach(3);
  acquire(3);
  const other = { ...identity, sid: 'other' };
  attach(4, other);
  acquire(4, other);
  await settle();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(frames.at(-1)).toMatchObject({ ch: 4, state: 'granted' });
  expect(port.close).not.toHaveBeenCalled();
  if (outcome === 'cancelled') input.onChannelClose(3, 'peer-close');
  finish(outcome === 'failed' ? false : receipt);
  await settle();
  expect(connect).toHaveBeenCalledTimes(outcome === 'confirmed' ? 3 : 2);
  if (outcome === 'confirmed') expect(frames.at(-1)).toMatchObject({ ch: 3, state: 'granted' });
  if (outcome === 'failed') expect(frames.at(-1)).toMatchObject({ ch: 3, state: 'refused-held' });
  if (outcome === 'cancelled') expect(frames.some(f => f.ch === 3)).toBe(false);
  expect(frames.filter(f => f.ch === 2)).toHaveLength(1);
});

it('stops immediately during a missing release without a second request or late success', async () => {
  let finish!: (result: unknown) => void;
  const native = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const { acquire, frames, input, release, port } = controls({ release: native });
  acquire();
  await settle();
  release(1);
  await settle();
  input.onLinkTerminated({ cause: 'killed', at: 100 });
  expect(port.close).toHaveBeenCalledOnce();
  expect(input.heldLeaseCount()).toBe(0);
  expect(native).toHaveBeenCalledOnce();
  finish(receipt);
  await settle();
  expect(frames.some(f => f.state === 'released')).toBe(false);
});
